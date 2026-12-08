#include "ancestor_policy.h"

#if !defined(_WIN32) || !defined(_WIN64) || !defined(_M_X64)
#error "Impact Atlas Windows private storage supports only win32-x64."
#endif

#include <bcrypt.h>
#include <aclapi.h>

#include <algorithm>
#include <array>
#include <climits>
#include <cstring>
#include <cwchar>
#include <limits>
#include <string_view>
#include <utility>

namespace impact_atlas::windows_private_storage {
namespace {

constexpr char kSecurityDigestDomain[] =
    "impact-atlas.windows.ancestor-security.v1";
constexpr char kStreamDigestDomain[] =
    "impact-atlas.windows.directory-streams.v1";
constexpr std::size_t kMaximumStreamBuffer = 1024U * 1024U;

class AlgorithmHandle final {
 public:
  ~AlgorithmHandle() {
    if (value_ != nullptr) {
      BCryptCloseAlgorithmProvider(value_, 0);
    }
  }
  BCRYPT_ALG_HANDLE* out() noexcept { return &value_; }
  BCRYPT_ALG_HANDLE get() const noexcept { return value_; }

 private:
  BCRYPT_ALG_HANDLE value_ = nullptr;
};

class HashHandle final {
 public:
  ~HashHandle() {
    if (value_ != nullptr) {
      BCryptDestroyHash(value_);
    }
  }
  BCRYPT_HASH_HANDLE* out() noexcept { return &value_; }
  BCRYPT_HASH_HANDLE get() const noexcept { return value_; }

 private:
  BCRYPT_HASH_HANDLE value_ = nullptr;
};

class LocalSecurityDescriptor final {
 public:
  ~LocalSecurityDescriptor() {
    if (value_ != nullptr) {
      LocalFree(value_);
    }
  }
  PSECURITY_DESCRIPTOR* out() noexcept { return &value_; }
  PSECURITY_DESCRIPTOR get() const noexcept { return value_; }

 private:
  PSECURITY_DESCRIPTOR value_ = nullptr;
};

void SecureClear(std::vector<unsigned char>* bytes) noexcept {
  if (bytes != nullptr && !bytes->empty()) {
    SecureZeroMemory(bytes->data(), bytes->size());
  }
}

void AppendUint16(std::vector<unsigned char>* bytes,
                  std::uint16_t value) {
  bytes->push_back(static_cast<unsigned char>(value & 0xffU));
  bytes->push_back(static_cast<unsigned char>((value >> 8U) & 0xffU));
}

void AppendUint32(std::vector<unsigned char>* bytes,
                  std::uint32_t value) {
  for (unsigned int shift = 0; shift < 32; shift += 8) {
    bytes->push_back(static_cast<unsigned char>((value >> shift) & 0xffU));
  }
}

bool EqualSidBytes(PSID left, PSID right) noexcept {
  return left != nullptr && right != nullptr && IsValidSid(left) &&
         IsValidSid(right) && EqualSid(left, right) != FALSE;
}

enum class PrincipalClass : std::uint8_t {
  kCurrentUser = 1,
  kLocalSystem = 2,
  kAdministrators = 3,
  kOther = 4
};

bool MakeWellKnownSid(WELL_KNOWN_SID_TYPE type,
                      std::array<unsigned char, SECURITY_MAX_SID_SIZE>* bytes,
                      DWORD* size) noexcept {
  *size = static_cast<DWORD>(bytes->size());
  return CreateWellKnownSid(type, nullptr, bytes->data(), size) != FALSE &&
         IsValidSid(bytes->data()) != FALSE;
}

bool ClassifySid(PSID sid, const std::vector<unsigned char>& current_user_sid,
                 PrincipalClass* result) noexcept {
  if (sid == nullptr || result == nullptr || !IsValidSid(sid) ||
      current_user_sid.empty() || !IsValidSid(
          const_cast<unsigned char*>(current_user_sid.data()))) {
    return false;
  }
  if (EqualSidBytes(sid,
                    const_cast<unsigned char*>(current_user_sid.data()))) {
    *result = PrincipalClass::kCurrentUser;
    return true;
  }
  std::array<unsigned char, SECURITY_MAX_SID_SIZE> system{};
  std::array<unsigned char, SECURITY_MAX_SID_SIZE> administrators{};
  DWORD system_size = 0;
  DWORD administrators_size = 0;
  if (!MakeWellKnownSid(WinLocalSystemSid, &system, &system_size) ||
      !MakeWellKnownSid(WinBuiltinAdministratorsSid, &administrators,
                        &administrators_size)) {
    SecureZeroMemory(system.data(), system.size());
    SecureZeroMemory(administrators.data(), administrators.size());
    return false;
  }
  if (EqualSidBytes(sid, system.data())) {
    *result = PrincipalClass::kLocalSystem;
  } else if (EqualSidBytes(sid, administrators.data())) {
    *result = PrincipalClass::kAdministrators;
  } else {
    *result = PrincipalClass::kOther;
  }
  SecureZeroMemory(system.data(), system.size());
  SecureZeroMemory(administrators.data(), administrators.size());
  return true;
}

bool IsAuthorizedPrincipal(PrincipalClass principal) noexcept {
  return principal == PrincipalClass::kCurrentUser ||
         principal == PrincipalClass::kLocalSystem ||
         principal == PrincipalClass::kAdministrators;
}

constexpr ACCESS_MASK kKnownDirectoryRights =
    FILE_READ_DATA | FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_READ_EA |
    FILE_WRITE_EA | FILE_EXECUTE | FILE_DELETE_CHILD | FILE_READ_ATTRIBUTES |
    FILE_WRITE_ATTRIBUTES | DELETE | READ_CONTROL | WRITE_DAC | WRITE_OWNER |
    SYNCHRONIZE;

constexpr ACCESS_MASK kMutationRights =
    FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA |
    FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | DELETE | WRITE_DAC |
    WRITE_OWNER;

constexpr ACCESS_MASK kOtherPrincipalRights =
    FILE_READ_DATA | FILE_READ_EA | FILE_EXECUTE | FILE_READ_ATTRIBUTES |
    READ_CONTROL | SYNCHRONIZE;

bool AppendSid(std::vector<unsigned char>* canonical, PSID sid) {
  if (!IsValidSid(sid)) {
    return false;
  }
  const DWORD length = GetLengthSid(sid);
  if (length == 0 || length > SECURITY_MAX_SID_SIZE) {
    return false;
  }
  AppendUint16(canonical, static_cast<std::uint16_t>(length));
  const auto* begin = static_cast<const unsigned char*>(sid);
  canonical->insert(canonical->end(), begin, begin + length);
  return true;
}

bool EqualWide(std::wstring_view left, std::wstring_view right) noexcept {
  return left.size() == right.size() && left.size() <= INT_MAX &&
         CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
                              right.data(), static_cast<int>(right.size()),
                              FALSE) == CSTR_EQUAL;
}

}  // namespace

bool HashDomainSeparated(const char* domain, const unsigned char* bytes,
                         std::size_t size, PolicyDigest* digest) noexcept {
  if (domain == nullptr || digest == nullptr ||
      (bytes == nullptr && size != 0) || size > ULONG_MAX) {
    return false;
  }
  AlgorithmHandle algorithm;
  if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(
          algorithm.out(), BCRYPT_SHA256_ALGORITHM, nullptr, 0))) {
    return false;
  }
  ULONG object_size = 0;
  ULONG hash_size = 0;
  ULONG received = 0;
  if (!BCRYPT_SUCCESS(BCryptGetProperty(
          algorithm.get(), BCRYPT_OBJECT_LENGTH,
          reinterpret_cast<PUCHAR>(&object_size), sizeof(object_size),
          &received, 0)) ||
      received != sizeof(object_size) || object_size == 0 ||
      !BCRYPT_SUCCESS(BCryptGetProperty(
          algorithm.get(), BCRYPT_HASH_LENGTH,
          reinterpret_cast<PUCHAR>(&hash_size), sizeof(hash_size),
          &received, 0)) ||
      received != sizeof(hash_size) || hash_size != digest->bytes.size()) {
    return false;
  }
  std::vector<unsigned char> hash_object(object_size);
  HashHandle hash;
  bool ok = BCRYPT_SUCCESS(BCryptCreateHash(
      algorithm.get(), hash.out(), hash_object.data(), object_size, nullptr, 0,
      0));
  const std::size_t domain_size = std::strlen(domain) + 1;
  if (ok && domain_size <= ULONG_MAX) {
    ok = BCRYPT_SUCCESS(BCryptHashData(
        hash.get(), reinterpret_cast<PUCHAR>(const_cast<char*>(domain)),
        static_cast<ULONG>(domain_size), 0));
  }
  if (ok && size != 0) {
    ok = BCRYPT_SUCCESS(BCryptHashData(
        hash.get(), const_cast<PUCHAR>(bytes), static_cast<ULONG>(size), 0));
  }
  if (ok) {
    ok = BCRYPT_SUCCESS(BCryptFinishHash(
        hash.get(), digest->bytes.data(),
        static_cast<ULONG>(digest->bytes.size()), 0));
  }
  SecureClear(&hash_object);
  if (!ok) {
    SecureZeroMemory(digest->bytes.data(), digest->bytes.size());
  }
  return ok;
}

std::string DigestHex(const PolicyDigest& digest) {
  constexpr char kHex[] = "0123456789abcdef";
  std::string result(digest.bytes.size() * 2, '0');
  for (std::size_t index = 0; index < digest.bytes.size(); ++index) {
    result[index * 2] = kHex[digest.bytes[index] >> 4];
    result[index * 2 + 1] = kHex[digest.bytes[index] & 0x0f];
  }
  return result;
}

AncestorPolicyReason EvaluateAncestorSecurityDescriptor(
    PSECURITY_DESCRIPTOR descriptor,
    const std::vector<unsigned char>& current_user_sid,
    PolicyDigest* digest) noexcept {
  try {
    if (descriptor == nullptr || digest == nullptr) {
      return AncestorPolicyReason::kDaclInvalid;
    }
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    DWORD revision = 0;
    if (!GetSecurityDescriptorControl(descriptor, &control, &revision) ||
        revision != SECURITY_DESCRIPTOR_REVISION) {
      return AncestorPolicyReason::kDaclInvalid;
    }
    PSID owner = nullptr;
    BOOL owner_defaulted = FALSE;
    if (!GetSecurityDescriptorOwner(descriptor, &owner, &owner_defaulted) ||
        owner == nullptr || !IsValidSid(owner)) {
      return AncestorPolicyReason::kOwnerRejected;
    }
    PrincipalClass owner_class = PrincipalClass::kOther;
    if (!ClassifySid(owner, current_user_sid, &owner_class) ||
        !IsAuthorizedPrincipal(owner_class)) {
      return AncestorPolicyReason::kOwnerRejected;
    }

    BOOL dacl_present = FALSE;
    BOOL dacl_defaulted = FALSE;
    PACL dacl = nullptr;
    if (!GetSecurityDescriptorDacl(descriptor, &dacl_present, &dacl,
                                   &dacl_defaulted) ||
        dacl_present == FALSE || dacl == nullptr) {
      return AncestorPolicyReason::kDaclMissing;
    }
    if (dacl->AclSize < sizeof(ACL)) {
      return AncestorPolicyReason::kDaclInvalid;
    }
    std::size_t structural_offset = sizeof(ACL);
    for (DWORD index = 0; index < dacl->AceCount; ++index) {
      if (structural_offset > dacl->AclSize ||
          dacl->AclSize - structural_offset < sizeof(ACE_HEADER)) {
        return AncestorPolicyReason::kAceMalformed;
      }
      const auto* header = reinterpret_cast<const ACE_HEADER*>(
          reinterpret_cast<const unsigned char*>(dacl) + structural_offset);
      if (header->AceSize < sizeof(ACE_HEADER) ||
          header->AceSize > dacl->AclSize - structural_offset) {
        return AncestorPolicyReason::kAceMalformed;
      }
      if (header->AceType != ACCESS_ALLOWED_ACE_TYPE &&
          header->AceType != ACCESS_DENIED_ACE_TYPE) {
        return AncestorPolicyReason::kAceUnsupported;
      }
      structural_offset += header->AceSize;
    }
    if (!IsValidAcl(dacl)) {
      return AncestorPolicyReason::kDaclInvalid;
    }
    ACL_SIZE_INFORMATION acl_info{};
    if (!GetAclInformation(dacl, &acl_info, sizeof(acl_info),
                           AclSizeInformation) ||
        acl_info.AclBytesInUse > dacl->AclSize ||
        acl_info.AceCount != dacl->AceCount) {
      return AncestorPolicyReason::kDaclInvalid;
    }

    std::vector<void*> ace_pointers;
    ace_pointers.reserve(acl_info.AceCount);
    bool deny_present = false;
    const auto acl_begin = reinterpret_cast<std::uintptr_t>(dacl);
    const auto acl_end = acl_begin + acl_info.AclBytesInUse;
    constexpr unsigned char kKnownAceFlags =
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE |
        NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE | INHERITED_ACE;
    for (DWORD index = 0; index < acl_info.AceCount; ++index) {
      void* raw = nullptr;
      if (!GetAce(dacl, index, &raw) || raw == nullptr) {
        return AncestorPolicyReason::kAceMalformed;
      }
      const auto start = reinterpret_cast<std::uintptr_t>(raw);
      const auto* header = static_cast<const ACE_HEADER*>(raw);
      if (start < acl_begin + sizeof(ACL) || start > acl_end ||
          acl_end - start < sizeof(ACE_HEADER) ||
          header->AceSize < sizeof(ACCESS_ALLOWED_ACE) ||
          header->AceSize > acl_end - start ||
          (header->AceFlags & ~kKnownAceFlags) != 0) {
        return AncestorPolicyReason::kAceMalformed;
      }
      if (header->AceType != ACCESS_ALLOWED_ACE_TYPE &&
          header->AceType != ACCESS_DENIED_ACE_TYPE) {
        return AncestorPolicyReason::kAceUnsupported;
      }
      const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
      PSID sid = const_cast<DWORD*>(&ace->SidStart);
      if (!IsValidSid(sid)) {
        return AncestorPolicyReason::kAceMalformed;
      }
      const DWORD sid_size = GetLengthSid(sid);
      const std::size_t sid_offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
      if (sid_size == 0 || sid_size > SECURITY_MAX_SID_SIZE ||
          sid_offset > header->AceSize ||
          sid_size > header->AceSize - sid_offset) {
        return AncestorPolicyReason::kAceMalformed;
      }
      deny_present = deny_present ||
                     header->AceType == ACCESS_DENIED_ACE_TYPE;
      ace_pointers.push_back(raw);
    }
    if (deny_present) {
      return AncestorPolicyReason::kDenyAmbiguous;
    }

    constexpr SECURITY_DESCRIPTOR_CONTROL kCanonicalControl =
        SE_OWNER_DEFAULTED | SE_DACL_DEFAULTED | SE_DACL_AUTO_INHERIT_REQ |
        SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED;
    std::vector<unsigned char> canonical;
    canonical.reserve(256 + acl_info.AclBytesInUse);
    canonical.push_back(static_cast<unsigned char>(owner_class));
    canonical.push_back(owner_defaulted != FALSE ? 1U : 0U);
    canonical.push_back(dacl_defaulted != FALSE ? 1U : 0U);
    AppendUint16(&canonical,
                 static_cast<std::uint16_t>(control & kCanonicalControl));
    canonical.push_back(dacl->AclRevision);
    AppendUint32(&canonical, acl_info.AceCount);
    if (!AppendSid(&canonical, owner)) {
      SecureClear(&canonical);
      return AncestorPolicyReason::kOwnerRejected;
    }

    bool inherited_seen = false;
    GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE,
                            FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
    for (void* raw : ace_pointers) {
      const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
      const bool inherited =
          (ace->Header.AceFlags & INHERITED_ACE) != 0;
      if (!inherited && inherited_seen) {
        SecureClear(&canonical);
        return AncestorPolicyReason::kDaclNoncanonical;
      }
      inherited_seen = inherited_seen || inherited;
      PSID sid = const_cast<DWORD*>(&ace->SidStart);
      PrincipalClass principal = PrincipalClass::kOther;
      if (!ClassifySid(sid, current_user_sid, &principal)) {
        SecureClear(&canonical);
        return AncestorPolicyReason::kAceMalformed;
      }
      ACCESS_MASK expanded = ace->Mask;
      MapGenericMask(&expanded, &mapping);
      if ((expanded & ~kKnownDirectoryRights) != 0) {
        SecureClear(&canonical);
        return AncestorPolicyReason::kRightsUnknown;
      }
      if (!IsAuthorizedPrincipal(principal) &&
          ((expanded & kMutationRights) != 0 ||
           (expanded & ~kOtherPrincipalRights) != 0)) {
        SecureClear(&canonical);
        return AncestorPolicyReason::kUnauthorizedAuthority;
      }
      canonical.push_back(static_cast<unsigned char>(principal));
      canonical.push_back(ace->Header.AceFlags);
      AppendUint32(&canonical, expanded);
      if (!AppendSid(&canonical, sid)) {
        SecureClear(&canonical);
        return AncestorPolicyReason::kAceMalformed;
      }
    }
    const bool hashed = HashDomainSeparated(
        kSecurityDigestDomain, canonical.data(), canonical.size(), digest);
    SecureClear(&canonical);
    return hashed ? AncestorPolicyReason::kAccepted
                  : AncestorPolicyReason::kNativeFailure;
  } catch (...) {
    return AncestorPolicyReason::kNativeFailure;
  }
}

AncestorPolicyReason QueryAncestorSecurity(
    HANDLE handle, const std::vector<unsigned char>& current_user_sid,
    PolicyDigest* digest) noexcept {
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE) {
    return AncestorPolicyReason::kSecurityUnavailable;
  }
  LocalSecurityDescriptor descriptor;
  PSID owner = nullptr;
  PACL dacl = nullptr;
  const DWORD status = GetSecurityInfo(
      handle, SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, nullptr,
      &dacl, nullptr, descriptor.out());
  if (status != ERROR_SUCCESS || descriptor.get() == nullptr) {
    return AncestorPolicyReason::kSecurityUnavailable;
  }
  return EvaluateAncestorSecurityDescriptor(descriptor.get(), current_user_sid,
                                            digest);
}

AncestorPolicyReason ClassifyDirectoryStreams(
    const unsigned char* bytes, std::size_t size, bool no_streams,
    PolicyDigest* digest) noexcept {
  try {
    if (digest == nullptr || (bytes == nullptr && !no_streams)) {
      return AncestorPolicyReason::kStreamMalformed;
    }
    std::vector<unsigned char> canonical;
    if (no_streams) {
      canonical.push_back(0);
    } else {
      if (size < offsetof(FILE_STREAM_INFO, StreamName) ||
          size > kMaximumStreamBuffer) {
        return AncestorPolicyReason::kStreamMalformed;
      }
      std::size_t offset = 0;
      bool default_seen = false;
      bool index_seen = false;
      std::size_t record_count = 0;
      for (;;) {
        if (offset > size ||
            size - offset < offsetof(FILE_STREAM_INFO, StreamName)) {
          return AncestorPolicyReason::kStreamMalformed;
        }
        const auto* stream = reinterpret_cast<const FILE_STREAM_INFO*>(
            bytes + offset);
        const std::size_t name_bytes = stream->StreamNameLength;
        if ((name_bytes % sizeof(wchar_t)) != 0 || name_bytes == 0 ||
            name_bytes > size - offset -
                             offsetof(FILE_STREAM_INFO, StreamName) ||
            stream->StreamSize.QuadPart < 0 ||
            stream->StreamAllocationSize.QuadPart < 0) {
          return AncestorPolicyReason::kStreamMalformed;
        }
        const std::wstring_view name(
            stream->StreamName, name_bytes / sizeof(wchar_t));
        if (name.find(L'\0') != std::wstring_view::npos) {
          return AncestorPolicyReason::kStreamMalformed;
        }
        unsigned char classification = 0;
        if (EqualWide(name, L"::$DATA")) {
          if (default_seen) {
            return AncestorPolicyReason::kStreamRejected;
          }
          default_seen = true;
          classification = 1;
        } else if (EqualWide(name, L":$I30:$INDEX_ALLOCATION")) {
          if (index_seen) {
            return AncestorPolicyReason::kStreamRejected;
          }
          index_seen = true;
          classification = 2;
        } else {
          return AncestorPolicyReason::kStreamRejected;
        }
        canonical.push_back(classification);
        ++record_count;
        if (record_count > 2) {
          return AncestorPolicyReason::kStreamRejected;
        }
        if (stream->NextEntryOffset == 0) {
          break;
        }
        if ((stream->NextEntryOffset % sizeof(void*)) != 0 ||
            stream->NextEntryOffset <
                offsetof(FILE_STREAM_INFO, StreamName) + name_bytes ||
            stream->NextEntryOffset > size - offset) {
          return AncestorPolicyReason::kStreamMalformed;
        }
        offset += stream->NextEntryOffset;
      }
      if (canonical.empty()) {
        return AncestorPolicyReason::kStreamMalformed;
      }
    }
    std::sort(canonical.begin(), canonical.end());
    return HashDomainSeparated(kStreamDigestDomain, canonical.data(),
                               canonical.size(), digest)
               ? AncestorPolicyReason::kAccepted
               : AncestorPolicyReason::kNativeFailure;
  } catch (...) {
    return AncestorPolicyReason::kNativeFailure;
  }
}

AncestorPolicyReason QueryDirectoryStreams(HANDLE handle,
                                           PolicyDigest* digest) noexcept {
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE || digest == nullptr) {
    return AncestorPolicyReason::kStreamUnavailable;
  }
  try {
    std::vector<unsigned char> buffer(4096);
    for (;;) {
      if (GetFileInformationByHandleEx(handle, FileStreamInfo, buffer.data(),
                                       static_cast<DWORD>(buffer.size()))) {
        const AncestorPolicyReason result = ClassifyDirectoryStreams(
            buffer.data(), buffer.size(), false, digest);
        SecureClear(&buffer);
        return result;
      }
      const DWORD error = GetLastError();
      if (error == ERROR_HANDLE_EOF) {
        const AncestorPolicyReason result =
            ClassifyDirectoryStreams(nullptr, 0, true, digest);
        SecureClear(&buffer);
        return result;
      }
      if ((error != ERROR_MORE_DATA &&
           error != ERROR_INSUFFICIENT_BUFFER) ||
          buffer.size() >= kMaximumStreamBuffer) {
        SecureClear(&buffer);
        return AncestorPolicyReason::kStreamUnavailable;
      }
      buffer.resize(std::min(buffer.size() * 2, kMaximumStreamBuffer));
    }
  } catch (...) {
    return AncestorPolicyReason::kNativeFailure;
  }
}

const char* AncestorPolicyReasonName(AncestorPolicyReason reason) noexcept {
  switch (reason) {
    case AncestorPolicyReason::kAccepted:
      return "accepted";
    case AncestorPolicyReason::kSecurityUnavailable:
      return "security_unavailable";
    case AncestorPolicyReason::kOwnerRejected:
      return "owner_rejected";
    case AncestorPolicyReason::kDaclMissing:
      return "dacl_missing";
    case AncestorPolicyReason::kDaclInvalid:
      return "dacl_invalid";
    case AncestorPolicyReason::kDaclNoncanonical:
      return "dacl_noncanonical";
    case AncestorPolicyReason::kDenyAmbiguous:
      return "deny_ambiguous";
    case AncestorPolicyReason::kAceUnsupported:
      return "ace_unsupported";
    case AncestorPolicyReason::kAceMalformed:
      return "ace_malformed";
    case AncestorPolicyReason::kUnauthorizedAuthority:
      return "unauthorized_authority";
    case AncestorPolicyReason::kRightsUnknown:
      return "rights_unknown";
    case AncestorPolicyReason::kStreamUnavailable:
      return "stream_unavailable";
    case AncestorPolicyReason::kStreamRejected:
      return "stream_rejected";
    case AncestorPolicyReason::kStreamMalformed:
      return "stream_malformed";
    case AncestorPolicyReason::kNativeFailure:
      return "native_failure";
  }
  return "native_failure";
}

}  // namespace impact_atlas::windows_private_storage

#include "support_probe.h"

#if !defined(_WIN32) || !defined(_WIN64) || !defined(_M_X64)
#error "Impact Atlas Windows private storage supports only win32-x64."
#endif

#include <windows.h>
#include <bcrypt.h>
#include <sddl.h>
#include <versionhelpers.h>

#include <algorithm>
#include <array>
#include <climits>
#include <cstddef>
#include <cwchar>
#include <iterator>
#include <string_view>
#include <utility>
#include <vector>

#include "handle_inheritance_policy.h"

namespace impact_atlas::windows_private_storage {
namespace {

constexpr std::uint32_t kRequiredNodeApiVersion = 10;
constexpr std::size_t kMaximumStateHomeCodeUnits = 32'000;
constexpr wchar_t kExtendedPrefix[] = L"\\\\?\\";
constexpr wchar_t kHarddiskVolumePrefix[] = L"\\Device\\HarddiskVolume";
constexpr char kSidHashDomain[] =
    "impact-atlas.windows.sid-identity.v1";

class UniqueHandle final {
 public:
  UniqueHandle() noexcept = default;
  explicit UniqueHandle(HANDLE value) noexcept : value_(value) {}
  ~UniqueHandle() { Reset(); }

  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;

  UniqueHandle(UniqueHandle&& other) noexcept
      : value_(std::exchange(other.value_, INVALID_HANDLE_VALUE)) {}

  UniqueHandle& operator=(UniqueHandle&& other) noexcept {
    if (this != &other) {
      Reset();
      value_ = std::exchange(other.value_, INVALID_HANDLE_VALUE);
    }
    return *this;
  }

  bool valid() const noexcept {
    return value_ != nullptr && value_ != INVALID_HANDLE_VALUE;
  }

  HANDLE get() const noexcept { return value_; }

  void Reset(HANDLE value = INVALID_HANDLE_VALUE) noexcept {
    if (valid()) {
      CloseHandle(value_);
    }
    value_ = value;
  }

 private:
  HANDLE value_ = INVALID_HANDLE_VALUE;
};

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

void SecureClear(std::vector<unsigned char>* bytes) noexcept {
  if (bytes != nullptr && !bytes->empty()) {
    SecureZeroMemory(bytes->data(), bytes->size());
  }
}

bool EqualOrdinalInsensitive(std::wstring_view left,
                             std::wstring_view right) noexcept {
  if (left.size() != right.size() || left.size() > INT_MAX) {
    return false;
  }
  return CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
                              right.data(), static_cast<int>(right.size()),
                              TRUE) == CSTR_EQUAL;
}

bool StartsWithInsensitive(std::wstring_view value,
                           std::wstring_view prefix) noexcept {
  return value.size() >= prefix.size() &&
         EqualOrdinalInsensitive(value.substr(0, prefix.size()), prefix);
}

bool IsAsciiDriveLetter(wchar_t value) noexcept {
  return (value >= L'A' && value <= L'Z') ||
         (value >= L'a' && value <= L'z');
}

bool IsReservedDosComponent(std::wstring_view component) noexcept {
  const std::size_t dot = component.find(L'.');
  const std::wstring_view base = component.substr(0, dot);
  constexpr std::array<std::wstring_view, 4> kFixed = {
      L"CON", L"PRN", L"AUX", L"NUL"};
  for (const auto candidate : kFixed) {
    if (EqualOrdinalInsensitive(base, candidate)) {
      return true;
    }
  }
  if (base.size() == 4 &&
      (StartsWithInsensitive(base, L"COM") ||
       StartsWithInsensitive(base, L"LPT")) &&
      base[3] >= L'1' && base[3] <= L'9') {
    return true;
  }
  return false;
}

bool HasValidComponents(std::wstring_view path) noexcept {
  if (path.size() == 3) {
    return true;
  }
  std::size_t start = 3;
  while (start < path.size()) {
    const std::size_t separator = path.find(L'\\', start);
    const std::size_t end =
        separator == std::wstring_view::npos ? path.size() : separator;
    const std::wstring_view component = path.substr(start, end - start);
    if (component.empty() || component == L"." || component == L".." ||
        component.back() == L'.' || component.back() == L' ' ||
        component.find_first_of(L"<>\"|?*") != std::wstring_view::npos ||
        IsReservedDosComponent(component)) {
      return false;
    }
    if (separator == std::wstring_view::npos) {
      break;
    }
    start = separator + 1;
  }
  return true;
}

bool NormalizeAndValidateStateHome(const std::wstring& input,
                                   std::wstring* normalized) noexcept {
  if (normalized == nullptr || input.size() < 3 ||
      input.size() > kMaximumStateHomeCodeUnits ||
      input.find(L'\0') != std::wstring::npos ||
      input.find(L'/') != std::wstring::npos ||
      !IsAsciiDriveLetter(input[0]) || input[1] != L':' ||
      input[2] != L'\\' || input.find(L':', 2) != std::wstring::npos ||
      (input.size() > 3 && input.back() == L'\\') ||
      !HasValidComponents(input)) {
    return false;
  }

  const DWORD required = GetFullPathNameW(input.c_str(), 0, nullptr, nullptr);
  if (required == 0 || required > kMaximumStateHomeCodeUnits + 1) {
    return false;
  }
  std::vector<wchar_t> buffer(required);
  const DWORD written = GetFullPathNameW(input.c_str(), required,
                                         buffer.data(), nullptr);
  if (written == 0 || written >= required) {
    return false;
  }
  const std::wstring candidate(buffer.data(), written);
  if (!EqualOrdinalInsensitive(input, candidate)) {
    return false;
  }
  *normalized = candidate;
  return true;
}

bool HasRequiredApis() noexcept {
  const HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
  const HMODULE advapi = GetModuleHandleW(L"advapi32.dll");
  const HMODULE bcrypt = GetModuleHandleW(L"bcrypt.dll");
  if (kernel == nullptr || advapi == nullptr || bcrypt == nullptr) {
    return false;
  }
  constexpr std::array<const char*, 5> kKernelApis = {
      "CreateFileW", "GetFileInformationByHandleEx",
      "GetFinalPathNameByHandleW", "GetVolumeInformationByHandleW",
      "QueryDosDeviceW"};
  for (const char* name : kKernelApis) {
    if (GetProcAddress(kernel, name) == nullptr) {
      return false;
    }
  }
  return GetProcAddress(advapi, "OpenProcessToken") != nullptr &&
         GetProcAddress(advapi, "GetTokenInformation") != nullptr &&
         GetProcAddress(advapi, "GetSecurityInfo") != nullptr &&
         GetProcAddress(advapi, "GetSecurityDescriptorOwner") != nullptr &&
         GetProcAddress(advapi, "GetSecurityDescriptorDacl") != nullptr &&
         GetProcAddress(bcrypt, "BCryptCreateHash") != nullptr &&
         GetProcAddress(bcrypt, "BCryptHashData") != nullptr &&
         GetProcAddress(bcrypt, "BCryptFinishHash") != nullptr;
}

bool HashSid(const unsigned char* sid_bytes, std::size_t sid_size,
             std::string* result) noexcept {
  if (sid_bytes == nullptr || sid_size == 0 || sid_size > ULONG_MAX ||
      result == nullptr) {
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
      received != sizeof(hash_size) || hash_size != 32) {
    return false;
  }

  std::vector<unsigned char> hash_object(object_size);
  std::vector<unsigned char> hash(hash_size);
  HashHandle hash_handle;
  bool ok = BCRYPT_SUCCESS(BCryptCreateHash(
      algorithm.get(), hash_handle.out(), hash_object.data(), object_size,
      nullptr, 0, 0));
  if (ok) {
    ok = BCRYPT_SUCCESS(BCryptHashData(
        hash_handle.get(),
        reinterpret_cast<PUCHAR>(const_cast<char*>(kSidHashDomain)),
        static_cast<ULONG>(sizeof(kSidHashDomain)), 0));
  }
  if (ok) {
    ok = BCRYPT_SUCCESS(BCryptHashData(
        hash_handle.get(), const_cast<PUCHAR>(sid_bytes),
        static_cast<ULONG>(sid_size), 0));
  }
  if (ok) {
    ok = BCRYPT_SUCCESS(BCryptFinishHash(
        hash_handle.get(), hash.data(), hash_size, 0));
  }
  if (ok) {
    constexpr char kHex[] = "0123456789abcdef";
    result->resize(hash.size() * 2);
    for (std::size_t index = 0; index < hash.size(); ++index) {
      (*result)[index * 2] = kHex[hash[index] >> 4];
      (*result)[index * 2 + 1] = kHex[hash[index] & 0x0f];
    }
  }
  SecureClear(&hash);
  SecureClear(&hash_object);
  return ok;
}

SupportReason PinProcessUserSid(std::string* sid_hash) noexcept {
  UniqueHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    return SupportReason::kProcessTokenUnavailable;
  }
  token.Reset(raw_token);

  DWORD needed = 0;
  SetLastError(ERROR_SUCCESS);
  if (GetTokenInformation(token.get(), TokenUser, nullptr, 0, &needed) ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER ||
      needed < sizeof(TOKEN_USER) || needed > 64 * 1024) {
    return SupportReason::kSidUnavailable;
  }
  std::vector<unsigned char> token_bytes(needed);
  if (!GetTokenInformation(token.get(), TokenUser, token_bytes.data(), needed,
                           &needed)) {
    SecureClear(&token_bytes);
    return SupportReason::kSidUnavailable;
  }
  const auto* token_user =
      reinterpret_cast<const TOKEN_USER*>(token_bytes.data());
  const auto buffer_start =
      reinterpret_cast<std::uintptr_t>(token_bytes.data());
  const auto buffer_end = buffer_start + token_bytes.size();
  const auto sid_start =
      reinterpret_cast<std::uintptr_t>(token_user->User.Sid);
  if (token_user->User.Sid == nullptr || sid_start < buffer_start ||
      sid_start >= buffer_end || !IsValidSid(token_user->User.Sid)) {
    SecureClear(&token_bytes);
    return SupportReason::kSidUnavailable;
  }
  const DWORD sid_length = GetLengthSid(token_user->User.Sid);
  if (sid_length == 0 || sid_length > SECURITY_MAX_SID_SIZE ||
      sid_length > buffer_end - sid_start) {
    SecureClear(&token_bytes);
    return SupportReason::kSidUnavailable;
  }
  std::vector<unsigned char> sid_copy(sid_length);
  if (!CopySid(sid_length, sid_copy.data(), token_user->User.Sid) ||
      !IsValidSid(sid_copy.data())) {
    SecureClear(&sid_copy);
    SecureClear(&token_bytes);
    return SupportReason::kSidUnavailable;
  }
  const bool hashed = HashSid(sid_copy.data(), sid_copy.size(), sid_hash);
  SecureClear(&sid_copy);
  SecureClear(&token_bytes);
  return hashed ? SupportReason::kSupported
                : SupportReason::kSidUnavailable;
}

bool IsMissingPathError(DWORD error) noexcept {
  return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
}

std::wstring ParentPath(const std::wstring& path) {
  if (path.size() <= 3) {
    return path.substr(0, 3);
  }
  const std::size_t separator = path.find_last_of(L'\\');
  if (separator == std::wstring::npos || separator < 3) {
    return path.substr(0, 3);
  }
  return path.substr(0, separator);
}

SupportReason OpenDirectoryNoFollow(const std::wstring& directory,
                                    UniqueHandle* handle) noexcept {
  SECURITY_ATTRIBUTES security_attributes{};
  security_attributes.nLength = sizeof(SECURITY_ATTRIBUTES);
  security_attributes.lpSecurityDescriptor = nullptr;
  security_attributes.bInheritHandle = FALSE;
  HANDLE opened = CreateFileW(
      directory.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      &security_attributes, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (opened == INVALID_HANDLE_VALUE) {
    return SupportReason::kAncestorUnavailable;
  }
  UniqueHandle local(opened);
  if (VerifyNonInheritableHandle(local.get()) !=
      HandleInheritancePolicyResult::kVerified) {
    return SupportReason::kAncestorUnavailable;
  }
  FILE_ATTRIBUTE_TAG_INFO tag_info{};
  if (!GetFileInformationByHandleEx(local.get(), FileAttributeTagInfo,
                                    &tag_info, sizeof(tag_info)) ||
      (tag_info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    return SupportReason::kAncestorUnavailable;
  }
  if ((tag_info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      tag_info.ReparseTag != 0) {
    return SupportReason::kReparsePoint;
  }
  *handle = std::move(local);
  return SupportReason::kSupported;
}

bool FinalPathMatches(HANDLE handle,
                      const std::wstring& expected) noexcept {
  const DWORD flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
  const DWORD required = GetFinalPathNameByHandleW(handle, nullptr, 0, flags);
  if (required == 0 || required > kMaximumStateHomeCodeUnits + 5) {
    return false;
  }
  std::vector<wchar_t> buffer(required + 1);
  const DWORD written = GetFinalPathNameByHandleW(
      handle, buffer.data(), static_cast<DWORD>(buffer.size()), flags);
  if (written == 0 || written >= buffer.size()) {
    return false;
  }
  std::wstring final_path(buffer.data(), written);
  if (StartsWithInsensitive(final_path, kExtendedPrefix)) {
    final_path.erase(0, std::size(kExtendedPrefix) - 1);
  }
  return EqualOrdinalInsensitive(final_path, expected);
}

SupportReason FindAndVerifyNearestAncestor(
    const std::wstring& state_home, std::wstring* nearest,
    UniqueHandle* nearest_handle) noexcept {
  std::wstring candidate = state_home;
  for (;;) {
    const DWORD attributes = GetFileAttributesW(candidate.c_str());
    if (attributes != INVALID_FILE_ATTRIBUTES) {
      break;
    }
    const DWORD error = GetLastError();
    if (!IsMissingPathError(error) || candidate.size() <= 3) {
      return SupportReason::kAncestorUnavailable;
    }
    const std::wstring parent = ParentPath(candidate);
    if (parent == candidate) {
      return SupportReason::kAncestorUnavailable;
    }
    candidate = parent;
  }

  std::vector<std::wstring> prefixes;
  prefixes.push_back(state_home.substr(0, 3));
  std::size_t cursor = 3;
  while (cursor < candidate.size()) {
    const std::size_t separator = candidate.find(L'\\', cursor);
    const std::size_t end = separator == std::wstring::npos
                                ? candidate.size()
                                : separator;
    prefixes.push_back(candidate.substr(0, end));
    if (separator == std::wstring::npos) {
      break;
    }
    cursor = separator + 1;
  }

  UniqueHandle current;
  for (const std::wstring& prefix : prefixes) {
    const SupportReason opened = OpenDirectoryNoFollow(prefix, &current);
    if (opened != SupportReason::kSupported) {
      return opened;
    }
    if (!FinalPathMatches(current.get(), prefix)) {
      return SupportReason::kAncestorUnavailable;
    }
  }
  if (!current.valid()) {
    return SupportReason::kAncestorUnavailable;
  }
  *nearest = candidate;
  *nearest_handle = std::move(current);
  return SupportReason::kSupported;
}

SupportReason VerifyVolumeAndFilesystem(const std::wstring& state_home,
                                        const std::wstring& nearest,
                                        HANDLE nearest_handle,
                                        SupportReceipt* receipt) noexcept {
  const std::wstring root = state_home.substr(0, 3);
  wchar_t device_name[512]{};
  const std::wstring drive = state_home.substr(0, 2);
  const DWORD device_length = QueryDosDeviceW(
      drive.c_str(), device_name, static_cast<DWORD>(std::size(device_name)));
  if (device_length == 0) {
    return SupportReason::kVolumeUnavailable;
  }
  if (!StartsWithInsensitive(device_name, kHarddiskVolumePrefix) ||
      GetDriveTypeW(root.c_str()) != DRIVE_FIXED) {
    return SupportReason::kUnsupportedVolume;
  }

  wchar_t volume_path[64]{};
  if (!GetVolumePathNameW(nearest.c_str(), volume_path,
                          static_cast<DWORD>(std::size(volume_path))) ||
      !EqualOrdinalInsensitive(volume_path, root)) {
    return SupportReason::kUnsupportedVolume;
  }
  receipt->local_fixed_volume = true;

  wchar_t filesystem[32]{};
  DWORD flags = 0;
  if (!GetVolumeInformationByHandleW(
          nearest_handle, nullptr, 0, nullptr, nullptr, &flags, filesystem,
          static_cast<DWORD>(std::size(filesystem)))) {
    return SupportReason::kFilesystemUnavailable;
  }
  if (!EqualOrdinalInsensitive(filesystem, L"NTFS")) {
    return SupportReason::kUnsupportedFilesystem;
  }
  receipt->ntfs = true;
  if ((flags & FILE_PERSISTENT_ACLS) == 0) {
    return SupportReason::kPersistentAclsUnavailable;
  }
  receipt->persistent_acls = true;
  return SupportReason::kSupported;
}

}  // namespace

const char* SupportReasonName(SupportReason reason) noexcept {
  switch (reason) {
    case SupportReason::kSupported:
      return "supported";
    case SupportReason::kInvalidStateHome:
      return "invalid_state_home";
    case SupportReason::kUnsupportedOperatingSystem:
      return "unsupported_operating_system";
    case SupportReason::kUnsupportedNodeApi:
      return "unsupported_node_api";
    case SupportReason::kRequiredApiUnavailable:
      return "required_api_unavailable";
    case SupportReason::kProcessTokenUnavailable:
      return "process_token_unavailable";
    case SupportReason::kSidUnavailable:
      return "sid_unavailable";
    case SupportReason::kVolumeUnavailable:
      return "volume_unavailable";
    case SupportReason::kUnsupportedVolume:
      return "unsupported_volume";
    case SupportReason::kFilesystemUnavailable:
      return "filesystem_unavailable";
    case SupportReason::kUnsupportedFilesystem:
      return "unsupported_filesystem";
    case SupportReason::kPersistentAclsUnavailable:
      return "persistent_acls_unavailable";
    case SupportReason::kAncestorUnavailable:
      return "ancestor_unavailable";
    case SupportReason::kReparsePoint:
      return "reparse_point";
    case SupportReason::kNativeFailure:
      return "native_failure";
  }
  return "native_failure";
}

SupportReceipt ProbeSupport(const std::wstring& state_home,
                            std::uint32_t node_api_version) noexcept {
  SupportReceipt receipt;
  receipt.node_api_version = node_api_version;
  try {
    if (!IsWindows10OrGreater()) {
      receipt.reason = SupportReason::kUnsupportedOperatingSystem;
      return receipt;
    }
    if (node_api_version < kRequiredNodeApiVersion) {
      receipt.reason = SupportReason::kUnsupportedNodeApi;
      return receipt;
    }
    receipt.required_apis = HasRequiredApis();
    if (!receipt.required_apis) {
      receipt.reason = SupportReason::kRequiredApiUnavailable;
      return receipt;
    }
    std::wstring normalized;
    if (!NormalizeAndValidateStateHome(state_home, &normalized)) {
      receipt.reason = SupportReason::kInvalidStateHome;
      return receipt;
    }

    receipt.reason = PinProcessUserSid(&receipt.sid_identity_hash);
    if (receipt.reason != SupportReason::kSupported) {
      return receipt;
    }

    std::wstring nearest;
    UniqueHandle nearest_handle;
    receipt.reason = FindAndVerifyNearestAncestor(
        normalized, &nearest, &nearest_handle);
    if (receipt.reason != SupportReason::kSupported) {
      return receipt;
    }
    receipt.nearest_existing_ancestor = true;
    receipt.reason = VerifyVolumeAndFilesystem(
        normalized, nearest, nearest_handle.get(), &receipt);
    if (receipt.reason != SupportReason::kSupported) {
      return receipt;
    }
    receipt.supported = true;
    return receipt;
  } catch (...) {
    receipt.supported = false;
    receipt.reason = SupportReason::kNativeFailure;
    receipt.sid_identity_hash.clear();
    return receipt;
  }
}

}  // namespace impact_atlas::windows_private_storage

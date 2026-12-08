#include "pin_store.h"

#if !defined(_WIN32) || !defined(_WIN64) || !defined(_M_X64)
#error "Impact Atlas Windows private storage supports only win32-x64."
#endif

#include <windows.h>
#include <versionhelpers.h>

#include <algorithm>
#include <array>
#include <climits>
#include <cstddef>
#include <cstring>
#include <cwchar>
#include <iterator>
#include <limits>
#include <string_view>
#include <utility>

namespace impact_atlas::windows_private_storage {
namespace {

constexpr std::uint32_t kRequiredNodeApiVersion = 10;
constexpr std::size_t kMaximumStateHomeCodeUnits = 32'000;
constexpr wchar_t kExtendedPrefix[] = L"\\\\?\\";
constexpr wchar_t kHarddiskVolumePrefix[] = L"\\Device\\HarddiskVolume";
constexpr char kSidIdentityDomain[] =
    "impact-atlas.windows.sid-identity.v1";
constexpr char kStoreIdentityDomain[] =
    "impact-atlas.windows.store-identity.v1";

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

void SecureClear(std::vector<unsigned char>* bytes) noexcept {
  if (bytes != nullptr && !bytes->empty()) {
    SecureZeroMemory(bytes->data(), bytes->size());
    bytes->clear();
  }
}

void SecureClear(std::wstring* text) noexcept {
  if (text != nullptr && !text->empty()) {
    SecureZeroMemory(text->data(), text->size() * sizeof(wchar_t));
    text->clear();
  }
}

void SecureClear(std::string* text) noexcept {
  if (text != nullptr && !text->empty()) {
    SecureZeroMemory(text->data(), text->size());
    text->clear();
  }
}

bool EqualOrdinalInsensitive(std::wstring_view left,
                             std::wstring_view right) noexcept {
  return left.size() == right.size() && left.size() <= INT_MAX &&
         CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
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
  return base.size() == 4 &&
         (StartsWithInsensitive(base, L"COM") ||
          StartsWithInsensitive(base, L"LPT")) &&
         base[3] >= L'1' && base[3] <= L'9';
}

bool HasValidComponents(std::wstring_view path) noexcept {
  if (path.size() == 3) {
    return true;
  }
  std::size_t start = 3;
  while (start < path.size()) {
    const std::size_t separator = path.find(L'\\', start);
    const std::size_t end = separator == std::wstring_view::npos
                                ? path.size()
                                : separator;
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
  const DWORD written =
      GetFullPathNameW(input.c_str(), required, buffer.data(), nullptr);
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
         GetProcAddress(bcrypt, "BCryptCreateHash") != nullptr &&
         GetProcAddress(bcrypt, "BCryptHashData") != nullptr &&
         GetProcAddress(bcrypt, "BCryptFinishHash") != nullptr;
}

PinReason VerifyFixedDriveNamespace(const std::wstring& state_home) noexcept {
  const std::wstring drive = state_home.substr(0, 2);
  const std::wstring root = state_home.substr(0, 3);
  wchar_t device_name[512]{};
  const DWORD device_length = QueryDosDeviceW(
      drive.c_str(), device_name, static_cast<DWORD>(std::size(device_name)));
  if (device_length == 0) {
    return PinReason::kVolumeUnavailable;
  }
  if (!StartsWithInsensitive(device_name, kHarddiskVolumePrefix) ||
      GetDriveTypeW(root.c_str()) != DRIVE_FIXED) {
    return PinReason::kUnsupportedVolume;
  }
  return PinReason::kPinned;
}

std::vector<std::wstring> PathPrefixes(const std::wstring& path) {
  std::vector<std::wstring> prefixes;
  prefixes.push_back(path.substr(0, 3));
  std::size_t cursor = 3;
  while (cursor < path.size()) {
    const std::size_t separator = path.find(L'\\', cursor);
    const std::size_t end = separator == std::wstring::npos
                                ? path.size()
                                : separator;
    prefixes.push_back(path.substr(0, end));
    if (separator == std::wstring::npos) {
      break;
    }
    cursor = separator + 1;
  }
  return prefixes;
}

PinReason PinProcessUserSid(std::vector<unsigned char>* sid_copy) noexcept {
  UniqueHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    return PinReason::kProcessTokenUnavailable;
  }
  token.Reset(raw_token);
  DWORD needed = 0;
  SetLastError(ERROR_SUCCESS);
  if (GetTokenInformation(token.get(), TokenUser, nullptr, 0, &needed) ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER ||
      needed < sizeof(TOKEN_USER) || needed > 64U * 1024U) {
    return PinReason::kSidUnavailable;
  }
  std::vector<unsigned char> token_bytes(needed);
  if (!GetTokenInformation(token.get(), TokenUser, token_bytes.data(), needed,
                           &needed)) {
    SecureClear(&token_bytes);
    return PinReason::kSidUnavailable;
  }
  const auto* token_user =
      reinterpret_cast<const TOKEN_USER*>(token_bytes.data());
  const auto buffer_start =
      reinterpret_cast<std::uintptr_t>(token_bytes.data());
  const auto buffer_end = buffer_start + token_bytes.size();
  const auto sid_start = reinterpret_cast<std::uintptr_t>(token_user->User.Sid);
  if (token_user->User.Sid == nullptr || sid_start < buffer_start ||
      sid_start >= buffer_end || !IsValidSid(token_user->User.Sid)) {
    SecureClear(&token_bytes);
    return PinReason::kSidUnavailable;
  }
  const DWORD sid_length = GetLengthSid(token_user->User.Sid);
  if (sid_length == 0 || sid_length > SECURITY_MAX_SID_SIZE ||
      sid_length > buffer_end - sid_start) {
    SecureClear(&token_bytes);
    return PinReason::kSidUnavailable;
  }
  sid_copy->resize(sid_length);
  if (!CopySid(sid_length, sid_copy->data(), token_user->User.Sid) ||
      !IsValidSid(sid_copy->data())) {
    SecureClear(sid_copy);
    SecureClear(&token_bytes);
    return PinReason::kSidUnavailable;
  }
  SecureClear(&token_bytes);
  return PinReason::kPinned;
}

bool IsMissingError(DWORD error) noexcept {
  return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
}

PinReason OpenAncestor(const std::wstring& path, UniqueHandle* result,
                       bool* missing) noexcept {
  if (result == nullptr || missing == nullptr) {
    return PinReason::kNativeFailure;
  }
  *missing = false;
  SECURITY_ATTRIBUTES security_attributes{};
  security_attributes.nLength = sizeof(security_attributes);
  security_attributes.bInheritHandle = FALSE;
  HANDLE opened = CreateFileW(
      path.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      &security_attributes, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (opened == INVALID_HANDLE_VALUE) {
    const DWORD error = GetLastError();
    if (IsMissingError(error)) {
      *missing = true;
      return PinReason::kPinned;
    }
    return error == ERROR_ACCESS_DENIED ? PinReason::kAccessDenied
                                        : PinReason::kAncestorUnavailable;
  }
  UniqueHandle local(opened);
  DWORD handle_flags = 0;
  if (!GetHandleInformation(local.get(), &handle_flags) ||
      (handle_flags & HANDLE_FLAG_INHERIT) != 0) {
    return PinReason::kAncestorUnavailable;
  }
  *result = std::move(local);
  return PinReason::kPinned;
}

PinReason QueryFinalPath(HANDLE handle, const std::wstring& expected,
                         std::wstring* final_path) noexcept {
  constexpr DWORD kFlags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
  const DWORD required = GetFinalPathNameByHandleW(handle, nullptr, 0, kFlags);
  if (required == 0 || required > kMaximumStateHomeCodeUnits + 5) {
    return PinReason::kIdentityUnavailable;
  }
  std::vector<wchar_t> buffer(required + 1);
  const DWORD written = GetFinalPathNameByHandleW(
      handle, buffer.data(), static_cast<DWORD>(buffer.size()), kFlags);
  if (written == 0 || written >= buffer.size()) {
    return PinReason::kIdentityUnavailable;
  }
  std::wstring candidate(buffer.data(), written);
  if (StartsWithInsensitive(candidate, kExtendedPrefix)) {
    candidate.erase(0, std::size(kExtendedPrefix) - 1);
  }
  if (!EqualOrdinalInsensitive(candidate, expected)) {
    SecureClear(&candidate);
    return PinReason::kIdentityChanged;
  }
  *final_path = std::move(candidate);
  return PinReason::kPinned;
}

PinReason MapPolicyReason(AncestorPolicyReason reason) noexcept {
  switch (reason) {
    case AncestorPolicyReason::kAccepted:
      return PinReason::kPinned;
    case AncestorPolicyReason::kSecurityUnavailable:
      return PinReason::kSecurityUnavailable;
    case AncestorPolicyReason::kOwnerRejected:
      return PinReason::kOwnerRejected;
    case AncestorPolicyReason::kDaclMissing:
      return PinReason::kDaclMissing;
    case AncestorPolicyReason::kDaclInvalid:
      return PinReason::kDaclInvalid;
    case AncestorPolicyReason::kDaclNoncanonical:
      return PinReason::kDaclNoncanonical;
    case AncestorPolicyReason::kDenyAmbiguous:
      return PinReason::kDenyAmbiguous;
    case AncestorPolicyReason::kAceUnsupported:
      return PinReason::kAceUnsupported;
    case AncestorPolicyReason::kAceMalformed:
      return PinReason::kAceMalformed;
    case AncestorPolicyReason::kUnauthorizedAuthority:
      return PinReason::kUnauthorizedAuthority;
    case AncestorPolicyReason::kRightsUnknown:
      return PinReason::kRightsUnknown;
    case AncestorPolicyReason::kStreamUnavailable:
      return PinReason::kStreamUnavailable;
    case AncestorPolicyReason::kStreamRejected:
      return PinReason::kStreamRejected;
    case AncestorPolicyReason::kStreamMalformed:
      return PinReason::kStreamMalformed;
    case AncestorPolicyReason::kNativeFailure:
      return PinReason::kNativeFailure;
  }
  return PinReason::kNativeFailure;
}

PinReason GatherAncestor(const std::wstring& expected,
                         const std::vector<unsigned char>& user_sid,
                         AncestorIdentity* identity, bool* missing) noexcept {
  UniqueHandle handle;
  PinReason reason = OpenAncestor(expected, &handle, missing);
  if (reason != PinReason::kPinned || *missing) {
    return reason;
  }
  FILE_ATTRIBUTE_TAG_INFO tag_info{};
  if (!GetFileInformationByHandleEx(handle.get(), FileAttributeTagInfo,
                                    &tag_info, sizeof(tag_info))) {
    return PinReason::kIdentityUnavailable;
  }
  if ((tag_info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    return PinReason::kNonDirectory;
  }
  if ((tag_info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      tag_info.ReparseTag != 0) {
    return PinReason::kReparsePoint;
  }
  FILE_ID_INFO file_id_info{};
  if (!GetFileInformationByHandleEx(handle.get(), FileIdInfo, &file_id_info,
                                    sizeof(file_id_info)) ||
      file_id_info.VolumeSerialNumber == 0 ||
      std::all_of(std::begin(file_id_info.FileId.Identifier),
                  std::end(file_id_info.FileId.Identifier),
                  [](unsigned char value) { return value == 0; })) {
    return PinReason::kIdentityUnavailable;
  }
  FILE_STANDARD_INFO standard_info{};
  if (!GetFileInformationByHandleEx(handle.get(), FileStandardInfo,
                                    &standard_info, sizeof(standard_info)) ||
      standard_info.Directory == FALSE || standard_info.DeletePending != FALSE ||
      standard_info.NumberOfLinks == 0) {
    return PinReason::kIdentityUnavailable;
  }
  wchar_t filesystem[32]{};
  DWORD filesystem_flags = 0;
  DWORD volume_serial = 0;
  if (!GetVolumeInformationByHandleW(
          handle.get(), nullptr, 0, &volume_serial, nullptr, &filesystem_flags,
          filesystem, static_cast<DWORD>(std::size(filesystem))) ||
      volume_serial == 0) {
    return PinReason::kVolumeUnavailable;
  }
  if (!EqualOrdinalInsensitive(filesystem, L"NTFS")) {
    return PinReason::kUnsupportedFilesystem;
  }
  if ((filesystem_flags & FILE_PERSISTENT_ACLS) == 0) {
    return PinReason::kPersistentAclsUnavailable;
  }
  std::wstring final_path;
  reason = QueryFinalPath(handle.get(), expected, &final_path);
  if (reason != PinReason::kPinned) {
    return reason;
  }
  PolicyDigest stream_digest;
  reason = MapPolicyReason(QueryDirectoryStreams(handle.get(), &stream_digest));
  if (reason != PinReason::kPinned) {
    SecureClear(&final_path);
    return reason;
  }
  PolicyDigest security_digest;
  reason = MapPolicyReason(
      QueryAncestorSecurity(handle.get(), user_sid, &security_digest));
  if (reason != PinReason::kPinned) {
    SecureClear(&final_path);
    return reason;
  }
  identity->expected_path = std::move(final_path);
  identity->file_id_volume = file_id_info.VolumeSerialNumber;
  identity->volume_serial = volume_serial;
  std::copy(std::begin(file_id_info.FileId.Identifier),
            std::end(file_id_info.FileId.Identifier),
            identity->file_id.begin());
  identity->attributes = tag_info.FileAttributes;
  identity->reparse_tag = tag_info.ReparseTag;
  identity->link_count = standard_info.NumberOfLinks;
  identity->security_digest = security_digest;
  identity->stream_digest = stream_digest;
  return PinReason::kPinned;
}

bool EqualIdentity(const AncestorIdentity& left,
                   const AncestorIdentity& right) noexcept {
  return EqualOrdinalInsensitive(left.expected_path, right.expected_path) &&
         left.file_id_volume == right.file_id_volume &&
         left.volume_serial == right.volume_serial &&
         left.file_id == right.file_id && left.attributes == right.attributes &&
         left.reparse_tag == right.reparse_tag &&
         left.link_count == right.link_count &&
         left.security_digest.bytes == right.security_digest.bytes &&
         left.stream_digest.bytes == right.stream_digest.bytes;
}

void AppendUint32(std::vector<unsigned char>* bytes,
                  std::uint32_t value) {
  for (unsigned int shift = 0; shift < 32; shift += 8) {
    bytes->push_back(static_cast<unsigned char>((value >> shift) & 0xffU));
  }
}

void AppendUint64(std::vector<unsigned char>* bytes,
                  std::uint64_t value) {
  for (unsigned int shift = 0; shift < 64; shift += 8) {
    bytes->push_back(static_cast<unsigned char>((value >> shift) & 0xffU));
  }
}

void AppendWide(std::vector<unsigned char>* bytes, const std::wstring& text) {
  AppendUint32(bytes, static_cast<std::uint32_t>(text.size()));
  const auto* begin = reinterpret_cast<const unsigned char*>(text.data());
  bytes->insert(bytes->end(), begin,
                begin + text.size() * sizeof(wchar_t));
}

bool ComputeStoreIdentity(StoreData* store) {
  std::vector<unsigned char> canonical;
  canonical.reserve(store->state_home.size() * sizeof(wchar_t) +
                    store->ancestors.size() * 128 + store->user_sid.size());
  AppendWide(&canonical, store->state_home);
  AppendUint32(&canonical,
               static_cast<std::uint32_t>(store->user_sid.size()));
  canonical.insert(canonical.end(), store->user_sid.begin(),
                   store->user_sid.end());
  AppendUint32(&canonical, store->existing_ancestor_count);
  AppendUint32(&canonical, store->missing_component_count);
  canonical.push_back(store->state_home_exists ? 1U : 0U);
  for (const AncestorIdentity& ancestor : store->ancestors) {
    AppendWide(&canonical, ancestor.expected_path);
    AppendUint64(&canonical, ancestor.file_id_volume);
    AppendUint32(&canonical, ancestor.volume_serial);
    canonical.insert(canonical.end(), ancestor.file_id.begin(),
                     ancestor.file_id.end());
    AppendUint32(&canonical, ancestor.attributes);
    AppendUint32(&canonical, ancestor.reparse_tag);
    AppendUint32(&canonical, ancestor.link_count);
    canonical.insert(canonical.end(), ancestor.security_digest.bytes.begin(),
                     ancestor.security_digest.bytes.end());
    canonical.insert(canonical.end(), ancestor.stream_digest.bytes.begin(),
                     ancestor.stream_digest.bytes.end());
  }
  for (const std::wstring& missing : store->missing_suffix) {
    AppendWide(&canonical, missing);
  }
  PolicyDigest digest;
  const bool ok = HashDomainSeparated(kStoreIdentityDomain, canonical.data(),
                                      canonical.size(), &digest);
  SecureClear(&canonical);
  if (ok) {
    store->store_identity_hash = DigestHex(digest);
  }
  SecureZeroMemory(digest.bytes.data(), digest.bytes.size());
  return ok;
}

}  // namespace

StoreData::~StoreData() { Close(); }

void StoreData::Close() noexcept {
  if (closed_) {
    return;
  }
  closed_ = true;
  SecureClear(&state_home);
  SecureClear(&user_sid);
  for (AncestorIdentity& ancestor : ancestors) {
    SecureClear(&ancestor.expected_path);
    SecureZeroMemory(ancestor.file_id.data(), ancestor.file_id.size());
    SecureZeroMemory(ancestor.security_digest.bytes.data(),
                     ancestor.security_digest.bytes.size());
    SecureZeroMemory(ancestor.stream_digest.bytes.data(),
                     ancestor.stream_digest.bytes.size());
    ancestor.file_id_volume = 0;
    ancestor.volume_serial = 0;
    ancestor.attributes = 0;
    ancestor.reparse_tag = 0;
    ancestor.link_count = 0;
  }
  ancestors.clear();
  for (std::wstring& missing : missing_suffix) {
    SecureClear(&missing);
  }
  missing_suffix.clear();
  SecureClear(&sid_identity_hash);
  SecureClear(&store_identity_hash);
  existing_ancestor_count = 0;
  missing_component_count = 0;
  state_home_exists = false;
}

PinStoreResult PinStore(const std::wstring& state_home,
                        std::uint32_t node_api_version) noexcept {
  PinStoreResult result;
  try {
#if defined(IMPACT_ATLAS_TEST_STORE_HARNESS)
    if (state_home == L"C:\\impact-atlas-synthetic-store") {
      auto store = std::make_unique<StoreData>();
      store->state_home = state_home;
      store->user_sid = {1, 2, 3, 4, 5, 6, 7, 8};
      store->sid_identity_hash = std::string(64, 'a');
      store->store_identity_hash = std::string(64, 'b');
      store->existing_ancestor_count = 3;
      store->missing_component_count = 2;
      store->state_home_exists = false;
      for (std::uint32_t index = 0; index < 3; ++index) {
        AncestorIdentity ancestor;
        ancestor.expected_path = state_home + std::to_wstring(index);
        ancestor.volume_serial = index + 1;
        ancestor.file_id_volume = index + 1;
        ancestor.file_id[0] = static_cast<unsigned char>(index + 1);
        store->ancestors.push_back(std::move(ancestor));
      }
      store->missing_suffix = {state_home + L"\\missing-a",
                               state_home + L"\\missing-b"};
      result.reason = PinReason::kPinned;
      result.store = std::move(store);
      return result;
    }
#endif
    if (!IsWindows10OrGreater()) {
      result.reason = PinReason::kUnsupportedOperatingSystem;
      return result;
    }
    if (node_api_version < kRequiredNodeApiVersion) {
      result.reason = PinReason::kUnsupportedNodeApi;
      return result;
    }
    if (!HasRequiredApis()) {
      result.reason = PinReason::kRequiredApiUnavailable;
      return result;
    }
    auto store = std::make_unique<StoreData>();
    if (!NormalizeAndValidateStateHome(state_home, &store->state_home)) {
      result.reason = PinReason::kInvalidStateHome;
      return result;
    }
    result.reason = PinProcessUserSid(&store->user_sid);
    if (result.reason != PinReason::kPinned) {
      return result;
    }
    PolicyDigest sid_digest;
    if (!HashDomainSeparated(kSidIdentityDomain, store->user_sid.data(),
                             store->user_sid.size(), &sid_digest)) {
      result.reason = PinReason::kSidUnavailable;
      return result;
    }
    store->sid_identity_hash = DigestHex(sid_digest);
    SecureZeroMemory(sid_digest.bytes.data(), sid_digest.bytes.size());
    result.reason = VerifyFixedDriveNamespace(store->state_home);
    if (result.reason != PinReason::kPinned) {
      return result;
    }

    const std::vector<std::wstring> prefixes = PathPrefixes(store->state_home);
    bool missing_seen = false;
    for (std::size_t index = 0; index < prefixes.size(); ++index) {
      if (missing_seen) {
        store->missing_suffix.push_back(prefixes[index]);
        continue;
      }
      AncestorIdentity identity;
      bool missing = false;
      result.reason =
          GatherAncestor(prefixes[index], store->user_sid, &identity, &missing);
      if (result.reason != PinReason::kPinned) {
        return result;
      }
      if (missing) {
        missing_seen = true;
        store->missing_suffix.push_back(prefixes[index]);
      } else {
        if (!store->ancestors.empty() &&
            identity.file_id_volume !=
                store->ancestors.front().file_id_volume) {
          result.reason = PinReason::kUnsupportedVolume;
          return result;
        }
        store->ancestors.push_back(std::move(identity));
      }
    }
    if (store->ancestors.empty()) {
      result.reason = PinReason::kAncestorUnavailable;
      return result;
    }

    for (const AncestorIdentity& expected : store->ancestors) {
      AncestorIdentity observed;
      bool missing = false;
      result.reason = GatherAncestor(expected.expected_path, store->user_sid,
                                     &observed, &missing);
      if (result.reason != PinReason::kPinned) {
        return result;
      }
      if (missing || !EqualIdentity(expected, observed)) {
        result.reason = PinReason::kIdentityChanged;
        return result;
      }
    }
    if (!store->missing_suffix.empty()) {
      UniqueHandle unexpected;
      bool still_missing = false;
      result.reason = OpenAncestor(store->missing_suffix.front(), &unexpected,
                                   &still_missing);
      if (result.reason != PinReason::kPinned) {
        return result;
      }
      if (!still_missing) {
        result.reason = PinReason::kIdentityChanged;
        return result;
      }
    }

    std::vector<unsigned char> revalidated_sid;
    result.reason = PinProcessUserSid(&revalidated_sid);
    if (result.reason != PinReason::kPinned) {
      SecureClear(&revalidated_sid);
      return result;
    }
    const bool same_sid = revalidated_sid == store->user_sid;
    SecureClear(&revalidated_sid);
    if (!same_sid) {
      result.reason = PinReason::kSidChanged;
      return result;
    }

    store->existing_ancestor_count =
        static_cast<std::uint32_t>(store->ancestors.size());
    store->missing_component_count =
        static_cast<std::uint32_t>(store->missing_suffix.size());
    store->state_home_exists = store->missing_suffix.empty();
    if (!ComputeStoreIdentity(store.get())) {
      result.reason = PinReason::kNativeFailure;
      return result;
    }
    result.reason = PinReason::kPinned;
    result.store = std::move(store);
    return result;
  } catch (...) {
    result.reason = PinReason::kNativeFailure;
    result.store.reset();
    return result;
  }
}

const char* PinReasonName(PinReason reason) noexcept {
  switch (reason) {
    case PinReason::kPinned:
      return "pinned";
    case PinReason::kInvalidStateHome:
      return "invalid_state_home";
    case PinReason::kUnsupportedOperatingSystem:
      return "unsupported_operating_system";
    case PinReason::kUnsupportedNodeApi:
      return "unsupported_node_api";
    case PinReason::kRequiredApiUnavailable:
      return "required_api_unavailable";
    case PinReason::kProcessTokenUnavailable:
      return "process_token_unavailable";
    case PinReason::kSidUnavailable:
      return "sid_unavailable";
    case PinReason::kSidChanged:
      return "sid_changed";
    case PinReason::kVolumeUnavailable:
      return "volume_unavailable";
    case PinReason::kUnsupportedVolume:
      return "unsupported_volume";
    case PinReason::kFilesystemUnavailable:
      return "filesystem_unavailable";
    case PinReason::kUnsupportedFilesystem:
      return "unsupported_filesystem";
    case PinReason::kPersistentAclsUnavailable:
      return "persistent_acls_unavailable";
    case PinReason::kAccessDenied:
      return "access_denied";
    case PinReason::kAncestorUnavailable:
      return "ancestor_unavailable";
    case PinReason::kNonDirectory:
      return "non_directory";
    case PinReason::kReparsePoint:
      return "reparse_point";
    case PinReason::kIdentityUnavailable:
      return "identity_unavailable";
    case PinReason::kIdentityChanged:
      return "identity_changed";
    case PinReason::kSecurityUnavailable:
      return "security_unavailable";
    case PinReason::kOwnerRejected:
      return "owner_rejected";
    case PinReason::kDaclMissing:
      return "dacl_missing";
    case PinReason::kDaclInvalid:
      return "dacl_invalid";
    case PinReason::kDaclNoncanonical:
      return "dacl_noncanonical";
    case PinReason::kDenyAmbiguous:
      return "deny_ambiguous";
    case PinReason::kAceUnsupported:
      return "ace_unsupported";
    case PinReason::kAceMalformed:
      return "ace_malformed";
    case PinReason::kUnauthorizedAuthority:
      return "unauthorized_authority";
    case PinReason::kRightsUnknown:
      return "rights_unknown";
    case PinReason::kStreamUnavailable:
      return "stream_unavailable";
    case PinReason::kStreamRejected:
      return "stream_rejected";
    case PinReason::kStreamMalformed:
      return "stream_malformed";
    case PinReason::kNativeFailure:
      return "native_failure";
  }
  return "native_failure";
}

}  // namespace impact_atlas::windows_private_storage

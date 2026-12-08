#ifndef IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_PIN_STORE_H_
#define IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_PIN_STORE_H_

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "ancestor_policy.h"

namespace impact_atlas::windows_private_storage {

enum class PinReason : std::uint8_t {
  kPinned,
  kInvalidStateHome,
  kUnsupportedOperatingSystem,
  kUnsupportedNodeApi,
  kRequiredApiUnavailable,
  kProcessTokenUnavailable,
  kSidUnavailable,
  kSidChanged,
  kVolumeUnavailable,
  kUnsupportedVolume,
  kFilesystemUnavailable,
  kUnsupportedFilesystem,
  kPersistentAclsUnavailable,
  kAccessDenied,
  kAncestorUnavailable,
  kNonDirectory,
  kReparsePoint,
  kIdentityUnavailable,
  kIdentityChanged,
  kSecurityUnavailable,
  kOwnerRejected,
  kDaclMissing,
  kDaclInvalid,
  kDaclNoncanonical,
  kDenyAmbiguous,
  kAceUnsupported,
  kAceMalformed,
  kUnauthorizedAuthority,
  kRightsUnknown,
  kStreamUnavailable,
  kStreamRejected,
  kStreamMalformed,
  kNativeFailure
};

struct AncestorIdentity final {
  std::wstring expected_path;
  std::uint64_t file_id_volume = 0;
  std::uint32_t volume_serial = 0;
  std::array<unsigned char, 16> file_id{};
  std::uint32_t attributes = 0;
  std::uint32_t reparse_tag = 0;
  std::uint32_t link_count = 0;
  PolicyDigest security_digest;
  PolicyDigest stream_digest;
};

class StoreData final {
 public:
  StoreData() = default;
  ~StoreData();
  StoreData(const StoreData&) = delete;
  StoreData& operator=(const StoreData&) = delete;

  void Close() noexcept;
  bool closed() const noexcept { return closed_; }

  std::string sid_identity_hash;
  std::string store_identity_hash;
  std::uint32_t existing_ancestor_count = 0;
  std::uint32_t missing_component_count = 0;
  bool state_home_exists = false;

  std::wstring state_home;
  std::vector<unsigned char> user_sid;
  std::vector<AncestorIdentity> ancestors;
  std::vector<std::wstring> missing_suffix;

 private:
  bool closed_ = false;
};

struct PinStoreResult final {
  PinReason reason = PinReason::kNativeFailure;
  std::unique_ptr<StoreData> store;
};

const char* PinReasonName(PinReason reason) noexcept;

PinStoreResult PinStore(const std::wstring& state_home,
                        std::uint32_t node_api_version) noexcept;

}  // namespace impact_atlas::windows_private_storage

#endif  // IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_PIN_STORE_H_

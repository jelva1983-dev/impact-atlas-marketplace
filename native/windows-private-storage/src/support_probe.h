#ifndef IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_SUPPORT_PROBE_H_
#define IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_SUPPORT_PROBE_H_

#include <cstdint>
#include <string>

namespace impact_atlas::windows_private_storage {

enum class SupportReason : std::uint8_t {
  kSupported,
  kInvalidStateHome,
  kUnsupportedOperatingSystem,
  kUnsupportedNodeApi,
  kRequiredApiUnavailable,
  kProcessTokenUnavailable,
  kSidUnavailable,
  kVolumeUnavailable,
  kUnsupportedVolume,
  kFilesystemUnavailable,
  kUnsupportedFilesystem,
  kPersistentAclsUnavailable,
  kAncestorUnavailable,
  kReparsePoint,
  kNativeFailure
};

struct SupportReceipt final {
  bool supported = false;
  SupportReason reason = SupportReason::kNativeFailure;
  std::uint32_t node_api_version = 0;
  bool required_apis = false;
  bool local_fixed_volume = false;
  bool ntfs = false;
  bool persistent_acls = false;
  bool nearest_existing_ancestor = false;
  std::string sid_identity_hash;
};

const char* SupportReasonName(SupportReason reason) noexcept;

SupportReceipt ProbeSupport(const std::wstring& state_home,
                            std::uint32_t node_api_version) noexcept;

}  // namespace impact_atlas::windows_private_storage

#endif  // IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_SUPPORT_PROBE_H_

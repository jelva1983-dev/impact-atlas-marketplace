#ifndef IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_ANCESTOR_POLICY_H_
#define IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_ANCESTOR_POLICY_H_

#include <windows.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace impact_atlas::windows_private_storage {

enum class AncestorPolicyReason : std::uint8_t {
  kAccepted,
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

struct PolicyDigest final {
  std::array<unsigned char, 32> bytes{};
};

const char* AncestorPolicyReasonName(AncestorPolicyReason reason) noexcept;

AncestorPolicyReason EvaluateAncestorSecurityDescriptor(
    PSECURITY_DESCRIPTOR descriptor,
    const std::vector<unsigned char>& current_user_sid,
    PolicyDigest* digest) noexcept;

AncestorPolicyReason QueryAncestorSecurity(
    HANDLE handle, const std::vector<unsigned char>& current_user_sid,
    PolicyDigest* digest) noexcept;

AncestorPolicyReason ClassifyDirectoryStreams(
    const unsigned char* bytes, std::size_t size, bool no_streams,
    PolicyDigest* digest) noexcept;

AncestorPolicyReason QueryDirectoryStreams(HANDLE handle,
                                           PolicyDigest* digest) noexcept;

bool HashDomainSeparated(const char* domain,
                         const unsigned char* bytes,
                         std::size_t size,
                         PolicyDigest* digest) noexcept;

std::string DigestHex(const PolicyDigest& digest);

}  // namespace impact_atlas::windows_private_storage

#endif  // IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_ANCESTOR_POLICY_H_

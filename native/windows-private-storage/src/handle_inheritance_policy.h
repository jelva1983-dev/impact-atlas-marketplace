#ifndef IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_HANDLE_INHERITANCE_POLICY_H_
#define IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_HANDLE_INHERITANCE_POLICY_H_

#include <windows.h>

#include <cstdint>

namespace impact_atlas::windows_private_storage {

enum class HandleInheritancePolicyResult : std::uint8_t {
  kVerified,
  kUnverifiable,
  kInheritable
};

inline HandleInheritancePolicyResult VerifyNonInheritableHandle(
    HANDLE handle) noexcept {
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE) {
    return HandleInheritancePolicyResult::kUnverifiable;
  }
  DWORD flags = 0;
  if (!GetHandleInformation(handle, &flags)) {
    return HandleInheritancePolicyResult::kUnverifiable;
  }
  return (flags & HANDLE_FLAG_INHERIT) == 0
             ? HandleInheritancePolicyResult::kVerified
             : HandleInheritancePolicyResult::kInheritable;
}

}  // namespace impact_atlas::windows_private_storage

#endif  // IMPACT_ATLAS_WINDOWS_PRIVATE_STORAGE_HANDLE_INHERITANCE_POLICY_H_

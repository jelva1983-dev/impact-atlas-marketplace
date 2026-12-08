#include <windows.h>

#include <cstddef>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

#include "handle_inheritance_policy.h"

namespace impact_atlas::windows_private_storage {
namespace {

class UniqueHandle final {
 public:
  explicit UniqueHandle(HANDLE value) noexcept : value_(value) {}
  ~UniqueHandle() { Reset(); }
  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;

  HANDLE get() const noexcept { return value_; }
  void Reset() noexcept {
    if (value_ != nullptr && value_ != INVALID_HANDLE_VALUE) {
      CloseHandle(value_);
    }
    value_ = INVALID_HANDLE_VALUE;
  }

 private:
  HANDLE value_ = INVALID_HANDLE_VALUE;
};

class Harness final {
 public:
  void Expect(const char* name, bool accepted) {
    cases_.emplace_back(name);
    if (accepted) {
      ++passed_;
    } else {
      failed_.emplace_back(name);
    }
  }

  int Finish() const {
    std::cout << "{\"total\":" << cases_.size() << ",\"passed\":"
              << passed_ << ",\"failed\":[";
    for (std::size_t index = 0; index < failed_.size(); ++index) {
      if (index != 0) std::cout << ',';
      std::cout << '\"' << failed_[index] << '\"';
    }
    std::cout << "],\"cases\":[";
    for (std::size_t index = 0; index < cases_.size(); ++index) {
      if (index != 0) std::cout << ',';
      std::cout << '\"' << cases_[index] << '\"';
    }
    std::cout << "]}";
    return failed_.empty() ? 0 : 1;
  }

 private:
  std::size_t passed_ = 0;
  std::vector<std::string> failed_;
  std::vector<std::string> cases_;
};

}  // namespace
}  // namespace impact_atlas::windows_private_storage

int wmain() {
  using impact_atlas::windows_private_storage::HandleInheritancePolicyResult;
  using impact_atlas::windows_private_storage::Harness;
  using impact_atlas::windows_private_storage::UniqueHandle;
  using impact_atlas::windows_private_storage::VerifyNonInheritableHandle;

  SECURITY_ATTRIBUTES non_inheritable_attributes{};
  non_inheritable_attributes.nLength = sizeof(SECURITY_ATTRIBUTES);
  non_inheritable_attributes.lpSecurityDescriptor = nullptr;
  non_inheritable_attributes.bInheritHandle = FALSE;
  UniqueHandle non_inheritable(CreateEventW(
      &non_inheritable_attributes, TRUE, FALSE, nullptr));

  SECURITY_ATTRIBUTES inheritable_attributes{};
  inheritable_attributes.nLength = sizeof(SECURITY_ATTRIBUTES);
  inheritable_attributes.lpSecurityDescriptor = nullptr;
  inheritable_attributes.bInheritHandle = TRUE;
  UniqueHandle inheritable(
      CreateEventW(&inheritable_attributes, TRUE, FALSE, nullptr));
  if (non_inheritable.get() == nullptr ||
      inheritable.get() == nullptr) {
    return 2;
  }

  Harness harness;
  harness.Expect(
      "non_inheritable_verified",
      VerifyNonInheritableHandle(non_inheritable.get()) ==
          HandleInheritancePolicyResult::kVerified);
  harness.Expect(
      "inheritable_rejected",
      VerifyNonInheritableHandle(inheritable.get()) ==
          HandleInheritancePolicyResult::kInheritable);
  DWORD flags_after_rejection = 0;
  harness.Expect(
      "rejection_does_not_repair",
      GetHandleInformation(inheritable.get(), &flags_after_rejection) != FALSE &&
          (flags_after_rejection & HANDLE_FLAG_INHERIT) != 0);
  harness.Expect(
      "invalid_handle_unverifiable",
      VerifyNonInheritableHandle(INVALID_HANDLE_VALUE) ==
          HandleInheritancePolicyResult::kUnverifiable);
  const HANDLE rejected_handle = inheritable.get();
  inheritable.Reset();
  harness.Expect(
      "rejected_handle_closed",
      VerifyNonInheritableHandle(rejected_handle) ==
          HandleInheritancePolicyResult::kUnverifiable);
  return harness.Finish();
}

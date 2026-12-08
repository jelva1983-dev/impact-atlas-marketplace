#include <windows.h>

#include <aclapi.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

#include "ancestor_policy.h"

namespace impact_atlas::windows_private_storage {
namespace {

struct SidBuffer final {
  std::array<unsigned char, SECURITY_MAX_SID_SIZE> bytes{};
  DWORD size = static_cast<DWORD>(bytes.size());
};

struct AceSpec final {
  bool deny = false;
  unsigned char flags = 0;
  ACCESS_MASK mask = 0;
  PSID sid = nullptr;
};

bool MakeSid(WELL_KNOWN_SID_TYPE type, SidBuffer* result) {
  result->size = static_cast<DWORD>(result->bytes.size());
  return CreateWellKnownSid(type, nullptr, result->bytes.data(),
                            &result->size) != FALSE;
}

std::vector<unsigned char> SidVector(const SidBuffer& sid) {
  return std::vector<unsigned char>(sid.bytes.begin(),
                                    sid.bytes.begin() + sid.size);
}

bool BuildAcl(const std::vector<AceSpec>& specs,
              std::vector<unsigned char>* storage) {
  storage->assign(4096, 0);
  auto* acl = reinterpret_cast<PACL>(storage->data());
  if (!InitializeAcl(acl, static_cast<DWORD>(storage->size()), ACL_REVISION)) {
    return false;
  }
  for (const AceSpec& spec : specs) {
    const BOOL added = spec.deny
                           ? AddAccessDeniedAceEx(acl, ACL_REVISION, spec.flags,
                                                  spec.mask, spec.sid)
                           : AddAccessAllowedAceEx(acl, ACL_REVISION,
                                                   spec.flags, spec.mask,
                                                   spec.sid);
    if (added == FALSE) {
      return false;
    }
  }
  return true;
}

bool BuildDescriptor(PSID owner, PACL dacl, BOOL dacl_present,
                     SECURITY_DESCRIPTOR* descriptor) {
  return InitializeSecurityDescriptor(descriptor,
                                      SECURITY_DESCRIPTOR_REVISION) != FALSE &&
         SetSecurityDescriptorOwner(descriptor, owner, FALSE) != FALSE &&
         SetSecurityDescriptorDacl(descriptor, dacl_present, dacl, FALSE) !=
             FALSE;
}

bool AddUnsupportedAce(PACL acl, unsigned char type, PSID sid) {
  const DWORD sid_size = GetLengthSid(sid);
  const std::size_t total = offsetof(ACCESS_ALLOWED_ACE, SidStart) + sid_size;
  std::vector<unsigned char> bytes(total, 0);
  auto* ace = reinterpret_cast<ACCESS_ALLOWED_ACE*>(bytes.data());
  ace->Header.AceType = type;
  ace->Header.AceFlags = 0;
  ace->Header.AceSize = static_cast<WORD>(total);
  ace->Mask = FILE_GENERIC_READ;
  std::memcpy(&ace->SidStart, sid, sid_size);
  const std::size_t acl_size = sizeof(ACL) + bytes.size();
  if (acl_size > 4096 || acl_size > MAXWORD) {
    return false;
  }
  std::memcpy(reinterpret_cast<unsigned char*>(acl) + sizeof(ACL),
              bytes.data(), bytes.size());
  acl->AclSize = static_cast<WORD>(acl_size);
  acl->AceCount = 1;
  return true;
}

std::vector<unsigned char> StreamFixture(
    const std::vector<std::wstring>& names) {
  std::vector<unsigned char> result;
  for (std::size_t index = 0; index < names.size(); ++index) {
    const std::size_t name_bytes = names[index].size() * sizeof(wchar_t);
    const std::size_t raw_size = offsetof(FILE_STREAM_INFO, StreamName) +
                                 name_bytes;
    const std::size_t record_size =
        index + 1 == names.size() ? raw_size : (raw_size + 7U) & ~7U;
    const std::size_t offset = result.size();
    result.resize(offset + record_size, 0);
    auto* stream =
        reinterpret_cast<FILE_STREAM_INFO*>(result.data() + offset);
    stream->NextEntryOffset =
        index + 1 == names.size() ? 0 : static_cast<DWORD>(record_size);
    stream->StreamNameLength = static_cast<DWORD>(name_bytes);
    stream->StreamSize.QuadPart = 0;
    stream->StreamAllocationSize.QuadPart = 0;
    std::memcpy(stream->StreamName, names[index].data(), name_bytes);
  }
  return result;
}

class Harness final {
 public:
  void Expect(const char* name, AncestorPolicyReason actual,
              AncestorPolicyReason expected) {
    ++total_;
    if (actual == expected) {
      passed_.emplace_back(name);
    } else {
      failed_.emplace_back(std::string(name) + ":" +
                           AncestorPolicyReasonName(actual));
    }
  }

  int Finish() const {
    std::cout << "{\"total\":" << total_ << ",\"passed\":"
              << passed_.size() << ",\"failed\":[";
    for (std::size_t index = 0; index < failed_.size(); ++index) {
      if (index != 0) {
        std::cout << ',';
      }
      std::cout << '\"' << failed_[index] << '\"';
    }
    std::cout << "],\"cases\":[";
    for (std::size_t index = 0; index < passed_.size(); ++index) {
      if (index != 0) {
        std::cout << ',';
      }
      std::cout << '\"' << passed_[index] << '\"';
    }
    std::cout << "]}\n";
    return failed_.empty() ? 0 : 1;
  }

 private:
  std::size_t total_ = 0;
  std::vector<std::string> passed_;
  std::vector<std::string> failed_;
};

}  // namespace
}  // namespace impact_atlas::windows_private_storage

int main() {
  using namespace impact_atlas::windows_private_storage;
  SidBuffer current;
  SidBuffer system;
  SidBuffer administrators;
  SidBuffer other;
  if (!MakeSid(WinBuiltinUsersSid, &current) ||
      !MakeSid(WinLocalSystemSid, &system) ||
      !MakeSid(WinBuiltinAdministratorsSid, &administrators) ||
      !MakeSid(WinWorldSid, &other)) {
    std::cerr << "setup:sids\n";
    return 2;
  }
  const std::vector<unsigned char> current_sid = SidVector(current);
  Harness harness;
  PolicyDigest digest;
  std::vector<unsigned char> acl_storage;
  SECURITY_DESCRIPTOR descriptor{};

  const auto evaluate = [&](PSID owner, const std::vector<AceSpec>& aces,
                            const char* name, AncestorPolicyReason expected) {
    if (!BuildAcl(aces, &acl_storage) ||
        !BuildDescriptor(owner, reinterpret_cast<PACL>(acl_storage.data()),
                         TRUE, &descriptor)) {
      return false;
    }
    harness.Expect(name,
                   EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                      &digest),
                   expected);
    return true;
  };

  const std::vector<AceSpec> accepted_aces = {
      {false, 0, FILE_ALL_ACCESS, current.bytes.data()},
      {false, INHERITED_ACE, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
       other.bytes.data()}};
  if (!evaluate(current.bytes.data(), accepted_aces, "owner_current",
                AncestorPolicyReason::kAccepted) ||
      !evaluate(system.bytes.data(), accepted_aces, "owner_system",
                AncestorPolicyReason::kAccepted) ||
      !evaluate(administrators.bytes.data(), accepted_aces, "owner_admin",
                AncestorPolicyReason::kAccepted) ||
      !evaluate(other.bytes.data(), accepted_aces, "owner_other",
                AncestorPolicyReason::kOwnerRejected)) {
    std::cerr << "setup:owners\n";
    return 2;
  }

  if (!InitializeSecurityDescriptor(&descriptor,
                                    SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorOwner(&descriptor, current.bytes.data(), FALSE) ||
      !SetSecurityDescriptorDacl(&descriptor, FALSE, nullptr, FALSE)) {
    std::cerr << "setup:absent\n";
    return 2;
  }
  harness.Expect("dacl_absent",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kDaclMissing);
  if (!SetSecurityDescriptorDacl(&descriptor, TRUE, nullptr, FALSE)) {
    std::cerr << "setup:null\n";
    return 2;
  }
  harness.Expect("dacl_null",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kDaclMissing);

  acl_storage.assign(sizeof(ACL), 0);
  auto* invalid_acl = reinterpret_cast<PACL>(acl_storage.data());
  invalid_acl->AclRevision = 0;
  invalid_acl->AclSize = static_cast<WORD>(sizeof(ACL));
  invalid_acl->AceCount = 0;
  if (!BuildDescriptor(current.bytes.data(), invalid_acl, TRUE, &descriptor)) {
    std::cerr << "setup:invalid-dacl\n";
    return 2;
  }
  harness.Expect("dacl_invalid",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kDaclInvalid);

  std::array<unsigned char, SECURITY_MAX_SID_SIZE> invalid_owner{};
  invalid_owner[0] = 0xff;
  if (!BuildAcl(accepted_aces, &acl_storage) ||
      !BuildDescriptor(invalid_owner.data(),
                       reinterpret_cast<PACL>(acl_storage.data()), TRUE,
                       &descriptor)) {
    std::cerr << "setup:invalid-owner\n";
    return 2;
  }
  harness.Expect("owner_unresolved",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kOwnerRejected);

  if (!evaluate(current.bytes.data(),
                {{false, INHERITED_ACE, FILE_GENERIC_READ, other.bytes.data()},
                 {false, 0, FILE_ALL_ACCESS, current.bytes.data()}},
                "dacl_noncanonical",
                AncestorPolicyReason::kDaclNoncanonical) ||
      !evaluate(current.bytes.data(),
                {{true, 0, FILE_WRITE_DATA, other.bytes.data()}},
                "deny_ambiguous", AncestorPolicyReason::kDenyAmbiguous) ||
      !evaluate(current.bytes.data(),
                {{false, 0, FILE_WRITE_DATA, other.bytes.data()}},
                "other_write",
                AncestorPolicyReason::kUnauthorizedAuthority) ||
      !evaluate(current.bytes.data(),
                {{false, 0, GENERIC_WRITE, other.bytes.data()}},
                "other_generic_write",
                AncestorPolicyReason::kUnauthorizedAuthority) ||
      !evaluate(current.bytes.data(),
                {{false, 0, GENERIC_ALL, other.bytes.data()}},
                "other_generic_all",
                AncestorPolicyReason::kUnauthorizedAuthority) ||
      !evaluate(current.bytes.data(),
                {{false, 0, ACCESS_SYSTEM_SECURITY, current.bytes.data()}},
                "unknown_mask", AncestorPolicyReason::kRightsUnknown)) {
    std::cerr << "setup:negative\n";
    return 2;
  }

  const std::array<unsigned char, 8> unsupported_types = {
      ACCESS_ALLOWED_OBJECT_ACE_TYPE, ACCESS_ALLOWED_CALLBACK_ACE_TYPE,
      ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE,
      ACCESS_ALLOWED_COMPOUND_ACE_TYPE, SYSTEM_RESOURCE_ATTRIBUTE_ACE_TYPE,
      SYSTEM_MANDATORY_LABEL_ACE_TYPE, SYSTEM_AUDIT_ACE_TYPE,
      SYSTEM_AUDIT_CALLBACK_ACE_TYPE};
  for (std::size_t index = 0; index < unsupported_types.size(); ++index) {
    acl_storage.assign(4096, 0);
    auto* acl = reinterpret_cast<PACL>(acl_storage.data());
    if (!InitializeAcl(acl, static_cast<DWORD>(acl_storage.size()),
                       ACL_REVISION_DS) ||
        !AddUnsupportedAce(acl, unsupported_types[index],
                           current.bytes.data()) ||
        !BuildDescriptor(current.bytes.data(), acl, TRUE, &descriptor)) {
      std::cerr << "setup:unsupported:" << index << "\n";
      return 2;
    }
    const std::string name = "unsupported_ace_" + std::to_string(index);
    harness.Expect(name.c_str(),
                   EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                      &digest),
                   AncestorPolicyReason::kAceUnsupported);
  }

  if (!BuildAcl({{false, 0, FILE_GENERIC_READ, other.bytes.data()}},
                &acl_storage)) {
    return 2;
  }
  auto* malformed_sid_ace = reinterpret_cast<ACCESS_ALLOWED_ACE*>(
      acl_storage.data() + sizeof(ACL));
  reinterpret_cast<unsigned char*>(&malformed_sid_ace->SidStart)[0] = 0xff;
  if (!BuildDescriptor(current.bytes.data(),
                       reinterpret_cast<PACL>(acl_storage.data()), TRUE,
                       &descriptor)) {
    return 2;
  }
  harness.Expect("ace_malformed_sid",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kDaclInvalid);

  acl_storage.assign(sizeof(ACL) + sizeof(ACE_HEADER), 0);
  auto* malformed_acl = reinterpret_cast<PACL>(acl_storage.data());
  malformed_acl->AclRevision = ACL_REVISION;
  malformed_acl->AclSize = static_cast<WORD>(acl_storage.size());
  malformed_acl->AceCount = 1;
  auto* malformed_header = reinterpret_cast<ACE_HEADER*>(
      acl_storage.data() + sizeof(ACL));
  malformed_header->AceType = ACCESS_ALLOWED_ACE_TYPE;
  malformed_header->AceSize = 2;
  if (!BuildDescriptor(current.bytes.data(), malformed_acl, TRUE,
                       &descriptor)) {
    return 2;
  }
  harness.Expect("ace_malformed_size",
                 EvaluateAncestorSecurityDescriptor(&descriptor, current_sid,
                                                    &digest),
                 AncestorPolicyReason::kAceMalformed);

  if (!BuildAcl({{false, 0, FILE_ALL_ACCESS, current.bytes.data()}},
                &acl_storage) ||
      !BuildDescriptor(current.bytes.data(),
                       reinterpret_cast<PACL>(acl_storage.data()), TRUE,
                       &descriptor)) {
    std::cerr << "setup:digest\n";
    return 2;
  }
  PolicyDigest first_digest;
  PolicyDigest second_digest;
  const AncestorPolicyReason first = EvaluateAncestorSecurityDescriptor(
      &descriptor, current_sid, &first_digest);
  const AncestorPolicyReason second = EvaluateAncestorSecurityDescriptor(
      &descriptor, current_sid, &second_digest);
  harness.Expect("digest_first", first, AncestorPolicyReason::kAccepted);
  harness.Expect("digest_second", second, AncestorPolicyReason::kAccepted);
  harness.Expect("digest_deterministic",
                 first_digest.bytes == second_digest.bytes
                     ? AncestorPolicyReason::kAccepted
                     : AncestorPolicyReason::kNativeFailure,
                 AncestorPolicyReason::kAccepted);

  PolicyDigest no_stream_digest;
  harness.Expect("streams_none",
                 ClassifyDirectoryStreams(nullptr, 0, true, &no_stream_digest),
                 AncestorPolicyReason::kAccepted);
  for (const auto& fixture :
       {StreamFixture({L"::$DATA"}),
        StreamFixture({L":$I30:$INDEX_ALLOCATION"}),
        StreamFixture({L"::$DATA", L":$I30:$INDEX_ALLOCATION"})}) {
    harness.Expect("streams_canonical",
                   ClassifyDirectoryStreams(fixture.data(), fixture.size(),
                                            false, &digest),
                   AncestorPolicyReason::kAccepted);
  }
  const auto default_stream = StreamFixture({L"::$DATA"});
  PolicyDigest default_stream_digest;
  const AncestorPolicyReason default_stream_reason =
      ClassifyDirectoryStreams(default_stream.data(), default_stream.size(),
                               false, &default_stream_digest);
  harness.Expect("streams_changed_digest",
                 default_stream_reason == AncestorPolicyReason::kAccepted &&
                         default_stream_digest.bytes != no_stream_digest.bytes
                     ? AncestorPolicyReason::kAccepted
                     : AncestorPolicyReason::kNativeFailure,
                 AncestorPolicyReason::kAccepted);
  for (const auto& fixture :
       {StreamFixture({L":named:$DATA"}),
        StreamFixture({L":$I30:$UNKNOWN"})}) {
    harness.Expect("streams_rejected",
                   ClassifyDirectoryStreams(fixture.data(), fixture.size(),
                                            false, &digest),
                   AncestorPolicyReason::kStreamRejected);
  }
  const std::array<unsigned char, 3> truncated = {0, 0, 0};
  harness.Expect("streams_truncated",
                 ClassifyDirectoryStreams(truncated.data(), truncated.size(),
                                          false, &digest),
                 AncestorPolicyReason::kStreamMalformed);

  return harness.Finish();
}

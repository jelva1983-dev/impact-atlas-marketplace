#include <node_api.h>

#if !defined(_WIN32) || !defined(_WIN64) || !defined(_M_X64)
#error "Impact Atlas Windows private storage supports only win32-x64."
#endif

#include <windows.h>

#include <cstdint>
#include <memory>
#include <new>
#include <string>
#include <utility>
#include <vector>

#include "pin_store.h"
#include "support_probe.h"

namespace impact_atlas::windows_private_storage {
namespace {

constexpr std::uint32_t kContractVersion = 1;
constexpr std::uint32_t kRequiredNodeApiVersion = 10;
constexpr std::size_t kMaximumStateHomeCodeUnits = 32'000;

struct ProbeWork final {
  napi_async_work async_work = nullptr;
  napi_deferred deferred = nullptr;
  std::wstring state_home;
  SupportReceipt receipt;
  std::uint32_t node_api_version = 0;
};

struct PinWork final {
  napi_async_work async_work = nullptr;
  napi_deferred deferred = nullptr;
  std::wstring state_home;
  PinStoreResult result;
  std::uint32_t node_api_version = 0;
};

enum class StoreField : std::uintptr_t {
  kSidIdentityHash = 1,
  kStoreIdentityHash = 2,
  kExistingAncestorCount = 3,
  kMissingComponentCount = 4,
  kStateHomeExists = 5
};

bool SetNamed(napi_env env, napi_value object, const char* name,
              napi_value value) noexcept {
  return napi_set_named_property(env, object, name, value) == napi_ok;
}

bool StringValue(napi_env env, const char* text, napi_value* value) noexcept {
  return napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, value) == napi_ok;
}

bool AddString(napi_env env, napi_value object, const char* name,
               const char* value) noexcept {
  napi_value created = nullptr;
  return StringValue(env, value, &created) &&
         SetNamed(env, object, name, created);
}

bool AddBoolean(napi_env env, napi_value object, const char* name,
                bool value) noexcept {
  napi_value created = nullptr;
  return napi_get_boolean(env, value, &created) == napi_ok &&
         SetNamed(env, object, name, created);
}

bool AddUint32(napi_env env, napi_value object, const char* name,
               std::uint32_t value) noexcept {
  napi_value created = nullptr;
  return napi_create_uint32(env, value, &created) == napi_ok &&
         SetNamed(env, object, name, created);
}

bool AddNullableSidHash(napi_env env, napi_value object,
                        const std::string& hash) noexcept {
  napi_value created = nullptr;
  if (hash.empty()) {
    if (napi_get_null(env, &created) != napi_ok) {
      return false;
    }
  } else if (!StringValue(env, hash.c_str(), &created)) {
    return false;
  }
  return SetNamed(env, object, "sidIdentityHash", created);
}

bool CreateReceipt(napi_env env, const SupportReceipt& receipt,
                   napi_value* result) noexcept {
  napi_value object = nullptr;
  if (napi_create_object(env, &object) != napi_ok ||
      !AddUint32(env, object, "contractVersion", kContractVersion) ||
      !AddBoolean(env, object, "supported", receipt.supported) ||
      !AddString(env, object, "reason", SupportReasonName(receipt.reason)) ||
      !AddString(env, object, "platform", "win32") ||
      !AddString(env, object, "architecture", "x64") ||
      !AddUint32(env, object, "nodeApiVersion", receipt.node_api_version) ||
      !AddBoolean(env, object, "requiredApis", receipt.required_apis) ||
      !AddString(env, object, "volumeType",
                 receipt.local_fixed_volume ? "local_fixed" : "unavailable") ||
      !AddString(env, object, "filesystem",
                 receipt.ntfs ? "ntfs" : "unavailable") ||
      !AddBoolean(env, object, "persistentAcls", receipt.persistent_acls) ||
      !AddString(env, object, "nearestExistingAncestor",
                 receipt.nearest_existing_ancestor ? "verified"
                                                   : "unavailable") ||
      !AddNullableSidHash(env, object, receipt.sid_identity_hash)) {
    return false;
  }
  *result = object;
  return true;
}

bool ReadStateHome(napi_env env, napi_value argument,
                   std::wstring* result) noexcept {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, argument, &type) != napi_ok || type != napi_string) {
    return false;
  }
  std::size_t length = 0;
  if (napi_get_value_string_utf16(env, argument, nullptr, 0, &length) !=
          napi_ok ||
      length == 0 || length > kMaximumStateHomeCodeUnits) {
    return false;
  }
  try {
    std::vector<char16_t> buffer(length + 1);
    std::size_t written = 0;
    if (napi_get_value_string_utf16(env, argument, buffer.data(), buffer.size(),
                                    &written) != napi_ok ||
        written != length) {
      return false;
    }
    result->resize(written);
    for (std::size_t index = 0; index < written; ++index) {
      (*result)[index] = static_cast<wchar_t>(buffer[index]);
    }
    SecureZeroMemory(buffer.data(), buffer.size() * sizeof(char16_t));
    return true;
  } catch (...) {
    return false;
  }
}

void ClearWide(std::wstring* value) noexcept {
  if (value != nullptr && !value->empty()) {
    SecureZeroMemory(value->data(), value->size() * sizeof(wchar_t));
    value->clear();
  }
}

void ExecuteProbe(napi_env, void* data) noexcept {
  auto* work = static_cast<ProbeWork*>(data);
  work->receipt = ProbeSupport(work->state_home, work->node_api_version);
  ClearWide(&work->state_home);
}

void CompleteProbe(napi_env env, napi_status status, void* data) noexcept {
  auto* work = static_cast<ProbeWork*>(data);
  napi_value result = nullptr;
  if (status != napi_ok) {
    work->receipt = SupportReceipt{};
    work->receipt.node_api_version = work->node_api_version;
  }
  if (CreateReceipt(env, work->receipt, &result)) {
    napi_resolve_deferred(env, work->deferred, result);
  } else {
    napi_value message = nullptr;
    napi_value error = nullptr;
    if (StringValue(env, "Windows native support probe failed.", &message) &&
        napi_create_error(env, nullptr, message, &error) == napi_ok) {
      napi_reject_deferred(env, work->deferred, error);
    }
  }
  napi_delete_async_work(env, work->async_work);
  delete work;
}

StoreData* ReadStoreThis(napi_env env, napi_callback_info info,
                         void** callback_data = nullptr) noexcept {
  napi_value this_value = nullptr;
  void* data = nullptr;
  if (napi_get_cb_info(env, info, nullptr, nullptr, &this_value,
                       callback_data == nullptr ? nullptr : &data) != napi_ok ||
      this_value == nullptr) {
    napi_throw_error(env, nullptr, "Invalid Windows native Store receiver.");
    return nullptr;
  }
  if (callback_data != nullptr) {
    *callback_data = data;
  }
  StoreData* store = nullptr;
  if (napi_unwrap(env, this_value, reinterpret_cast<void**>(&store)) !=
          napi_ok ||
      store == nullptr) {
    napi_throw_error(env, nullptr, "Invalid Windows native Store receiver.");
    return nullptr;
  }
  return store;
}

napi_value StoreFieldGetter(napi_env env, napi_callback_info info) noexcept {
  void* callback_data = nullptr;
  StoreData* store = ReadStoreThis(env, info, &callback_data);
  if (store == nullptr) {
    return nullptr;
  }
  if (store->closed()) {
    napi_throw_error(env, nullptr, "Windows native Store is closed.");
    return nullptr;
  }
  const auto field = static_cast<StoreField>(
      reinterpret_cast<std::uintptr_t>(callback_data));
  napi_value result = nullptr;
  switch (field) {
    case StoreField::kSidIdentityHash:
      if (!StringValue(env, store->sid_identity_hash.c_str(), &result)) {
        return nullptr;
      }
      return result;
    case StoreField::kStoreIdentityHash:
      if (!StringValue(env, store->store_identity_hash.c_str(), &result)) {
        return nullptr;
      }
      return result;
    case StoreField::kExistingAncestorCount:
      if (napi_create_uint32(env, store->existing_ancestor_count, &result) !=
          napi_ok) {
        return nullptr;
      }
      return result;
    case StoreField::kMissingComponentCount:
      if (napi_create_uint32(env, store->missing_component_count, &result) !=
          napi_ok) {
        return nullptr;
      }
      return result;
    case StoreField::kStateHomeExists:
      if (napi_get_boolean(env, store->state_home_exists, &result) != napi_ok) {
        return nullptr;
      }
      return result;
  }
  napi_throw_error(env, nullptr, "Invalid Windows native Store field.");
  return nullptr;
}

napi_value StoreClose(napi_env env, napi_callback_info info) noexcept {
  StoreData* store = ReadStoreThis(env, info);
  if (store == nullptr) {
    return nullptr;
  }
  store->Close();
  napi_value result = nullptr;
  if (napi_get_undefined(env, &result) != napi_ok) {
    return nullptr;
  }
  return result;
}

napi_value StoreRedactedString(napi_env env,
                               napi_callback_info) noexcept {
  napi_value result = nullptr;
  if (!StringValue(env, "[ImpactAtlasStore]", &result)) {
    return nullptr;
  }
  return result;
}

napi_value StoreToJson(napi_env env, napi_callback_info) noexcept {
  napi_throw_error(env, nullptr, "Windows native Store is not serializable.");
  return nullptr;
}

napi_value StoreNotCallable(napi_env env, napi_callback_info) noexcept {
  napi_throw_error(env, nullptr, "Windows native Store is not callable.");
  return nullptr;
}

void FinalizeStore(napi_env, void* data, void*) noexcept {
  auto* store = static_cast<StoreData*>(data);
  if (store != nullptr) {
    store->Close();
    delete store;
  }
}

bool DefineSymbolMethod(napi_env env, napi_value store, napi_value symbol,
                        napi_callback callback) noexcept {
  napi_property_descriptor descriptor{};
  descriptor.name = symbol;
  descriptor.method = callback;
  descriptor.attributes = napi_default;
  return napi_define_properties(env, store, 1, &descriptor) == napi_ok;
}

bool DefineStoreSymbols(napi_env env, napi_value store) noexcept {
  napi_value global = nullptr;
  napi_value symbol_constructor = nullptr;
  napi_value symbol_for = nullptr;
  napi_value inspect_key = nullptr;
  napi_value inspect_symbol = nullptr;
  if (napi_get_global(env, &global) != napi_ok ||
      napi_get_named_property(env, global, "Symbol", &symbol_constructor) !=
          napi_ok ||
      napi_get_named_property(env, symbol_constructor, "for", &symbol_for) !=
          napi_ok ||
      !StringValue(env, "nodejs.util.inspect.custom", &inspect_key) ||
      napi_call_function(env, symbol_constructor, symbol_for, 1, &inspect_key,
                         &inspect_symbol) != napi_ok ||
      !DefineSymbolMethod(env, store, inspect_symbol, StoreRedactedString)) {
    return false;
  }
  napi_value dispose_symbol = nullptr;
  if (napi_get_named_property(env, symbol_constructor, "dispose",
                              &dispose_symbol) == napi_ok) {
    napi_valuetype dispose_type = napi_undefined;
    if (napi_typeof(env, dispose_symbol, &dispose_type) == napi_ok &&
        dispose_type == napi_symbol &&
        !DefineSymbolMethod(env, store, dispose_symbol, StoreClose)) {
      return false;
    }
  }
  return true;
}

bool CreateStore(napi_env env, std::unique_ptr<StoreData>* owner,
                 napi_value* result) noexcept {
  napi_value external = nullptr;
  if (owner == nullptr || owner->get() == nullptr) {
    return false;
  }
  StoreData* native_store = owner->release();
  if (napi_create_function(env, "ImpactAtlasStore", NAPI_AUTO_LENGTH,
                           StoreNotCallable, nullptr, &external) != napi_ok ||
      napi_wrap(env, external, native_store, FinalizeStore, nullptr, nullptr) !=
          napi_ok) {
    owner->reset(native_store);
    return false;
  }
  const napi_property_descriptor properties[] = {
      {"sidIdentityHash", nullptr, nullptr, StoreFieldGetter, nullptr, nullptr,
       napi_default,
       reinterpret_cast<void*>(StoreField::kSidIdentityHash)},
      {"storeIdentityHash", nullptr, nullptr, StoreFieldGetter, nullptr,
       nullptr, napi_default,
       reinterpret_cast<void*>(StoreField::kStoreIdentityHash)},
      {"existingAncestorCount", nullptr, nullptr, StoreFieldGetter, nullptr,
       nullptr, napi_default,
       reinterpret_cast<void*>(StoreField::kExistingAncestorCount)},
      {"missingComponentCount", nullptr, nullptr, StoreFieldGetter, nullptr,
       nullptr, napi_default,
       reinterpret_cast<void*>(StoreField::kMissingComponentCount)},
      {"stateHomeExists", nullptr, nullptr, StoreFieldGetter, nullptr, nullptr,
       napi_default, reinterpret_cast<void*>(StoreField::kStateHomeExists)},
      {"close", nullptr, StoreClose, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"toString", nullptr, StoreRedactedString, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"toJSON", nullptr, StoreToJson, nullptr, nullptr, nullptr, napi_default,
       nullptr}};
  if (napi_define_properties(env, external, std::size(properties), properties) !=
          napi_ok ||
      !DefineStoreSymbols(env, external) ||
      napi_object_freeze(env, external) != napi_ok) {
    return false;
  }
  *result = external;
  return true;
}

void ExecutePin(napi_env, void* data) noexcept {
  auto* work = static_cast<PinWork*>(data);
  work->result = PinStore(work->state_home, work->node_api_version);
  ClearWide(&work->state_home);
}

bool CreatePinError(napi_env env, PinReason reason,
                    napi_value* error) noexcept {
  napi_value message = nullptr;
  return StringValue(env, "Windows native store pinning failed.", &message) &&
         napi_create_error(env, nullptr, message, error) == napi_ok &&
         AddString(env, *error, "code", PinReasonName(reason));
}

void CompletePin(napi_env env, napi_status status, void* data) noexcept {
  auto* work = static_cast<PinWork*>(data);
  napi_value value = nullptr;
  if (status == napi_ok && work->result.reason == PinReason::kPinned &&
      CreateStore(env, &work->result.store, &value)) {
    napi_resolve_deferred(env, work->deferred, value);
  } else {
    const PinReason reason = status == napi_ok ? work->result.reason
                                               : PinReason::kNativeFailure;
    if (CreatePinError(env, reason, &value)) {
      napi_reject_deferred(env, work->deferred, value);
    }
  }
  napi_delete_async_work(env, work->async_work);
  delete work;
}

template <typename Work>
bool InitializeWorkInput(napi_env env, napi_callback_info info,
                         Work* work) noexcept {
  std::size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok) {
    return false;
  }
  if (argc != 1 || !ReadStateHome(env, argv[0], &work->state_home)) {
    work->state_home.clear();
  }
  if (napi_get_version(env, &work->node_api_version) != napi_ok) {
    work->node_api_version = 0;
  }
  return true;
}

napi_value ProbeSupportCallback(napi_env env,
                                napi_callback_info info) noexcept {
  auto* work = new (std::nothrow) ProbeWork();
  if (work == nullptr || !InitializeWorkInput(env, info, work)) {
    delete work;
    napi_throw_error(env, nullptr, "Windows native support probe failed.");
    return nullptr;
  }
  napi_value promise = nullptr;
  napi_value resource_name = nullptr;
  if (napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      !StringValue(env, "impact-atlas:probeSupport", &resource_name) ||
      napi_create_async_work(env, nullptr, resource_name, ExecuteProbe,
                             CompleteProbe, work, &work->async_work) != napi_ok ||
      napi_queue_async_work(env, work->async_work) != napi_ok) {
    if (work->async_work != nullptr) {
      napi_delete_async_work(env, work->async_work);
    }
    delete work;
    napi_throw_error(env, nullptr, "Windows native support probe failed.");
    return nullptr;
  }
  return promise;
}

napi_value PinStoreCallback(napi_env env, napi_callback_info info) noexcept {
  auto* work = new (std::nothrow) PinWork();
  if (work == nullptr || !InitializeWorkInput(env, info, work)) {
    delete work;
    napi_throw_error(env, nullptr, "Windows native store pinning failed.");
    return nullptr;
  }
  napi_value promise = nullptr;
  napi_value resource_name = nullptr;
  if (napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      !StringValue(env, "impact-atlas:pinStore", &resource_name) ||
      napi_create_async_work(env, nullptr, resource_name, ExecutePin,
                             CompletePin, work, &work->async_work) != napi_ok ||
      napi_queue_async_work(env, work->async_work) != napi_ok) {
    if (work->async_work != nullptr) {
      napi_delete_async_work(env, work->async_work);
    }
    delete work;
    napi_throw_error(env, nullptr, "Windows native store pinning failed.");
    return nullptr;
  }
  return promise;
}

}  // namespace
}  // namespace impact_atlas::windows_private_storage

NAPI_MODULE_INIT() {
  std::uint32_t runtime_version = 0;
  if (napi_get_version(env, &runtime_version) != napi_ok ||
      runtime_version <
          impact_atlas::windows_private_storage::kRequiredNodeApiVersion) {
    napi_throw_error(env, nullptr, "Windows native support is unavailable.");
    return nullptr;
  }
  napi_value probe = nullptr;
  napi_value pin = nullptr;
  if (napi_create_function(
          env, "probeSupport", NAPI_AUTO_LENGTH,
          impact_atlas::windows_private_storage::ProbeSupportCallback, nullptr,
          &probe) != napi_ok ||
      napi_create_function(
          env, "pinStore", NAPI_AUTO_LENGTH,
          impact_atlas::windows_private_storage::PinStoreCallback, nullptr,
          &pin) != napi_ok ||
      napi_set_named_property(env, exports, "probeSupport", probe) != napi_ok ||
      napi_set_named_property(env, exports, "pinStore", pin) != napi_ok) {
    napi_throw_error(env, nullptr, "Windows native support is unavailable.");
    return nullptr;
  }
  return exports;
}

{
  "targets": [
    {
      "target_name": "impact_atlas_windows_private_storage",
      "type": "loadable_module",
      "sources": [
        "src/addon.cc",
        "src/ancestor_policy.cc",
        "src/pin_store.cc",
        "src/support_probe.cc"
      ],
      "include_dirs": [
        "src"
      ],
      "defines": [
        "NAPI_VERSION=10",
        "NOMINMAX",
        "UNICODE",
        "_UNICODE",
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "WIN32_LEAN_AND_MEAN"
      ],
      "libraries": [
        "Advapi32.lib",
        "Bcrypt.lib"
      ],
      "conditions": [
        [
          "OS=='win' and target_arch=='x64'",
          {
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": [
                  "/permissive-",
                  "/sdl",
                  "/guard:cf",
                  "/utf-8"
                ],
                "AdditionalOptions!": [
                  "-std:c++20"
                ],
                "BufferSecurityCheck": "true",
                "CompileAs": "2",
                "EnableEnhancedInstructionSet": "0",
                "ExceptionHandling": "1",
                "FavorSizeOrSpeed": "1",
                "LanguageStandard": "stdcpp17",
                "Optimization": "2",
                "RuntimeLibrary": "0",
                "RuntimeTypeInfo": "false",
                "WarningLevel": "4",
                "WarnAsError": "true",
                "WholeProgramOptimization": "true"
              },
              "VCLinkerTool": {
                "AdditionalOptions": [
                  "/guard:cf",
                  "/DYNAMICBASE",
                  "/NXCOMPAT",
                  "/HIGHENTROPYVA",
                  "/Brepro",
                  "/INCREMENTAL:NO",
                  "/OPT:REF",
                  "/OPT:ICF"
                ],
                "DataExecutionPrevention": "2",
                "EnableCOMDATFolding": "2",
                "GenerateDebugInformation": "false",
                "LinkIncremental": "1",
                "OptimizeReferences": "2",
                "RandomizedBaseAddress": "2",
                "TargetMachine": "17"
              }
            }
          },
          {
            "type": "none"
          }
        ]
      ]
    },
    {
      "target_name": "impact_atlas_windows_security_policy_harness",
      "type": "executable",
      "sources": [
        "src/ancestor_policy.cc",
        "test/policy_harness.cc"
      ],
      "include_dirs": [
        "src"
      ],
      "defines": [
        "NOMINMAX",
        "UNICODE",
        "_UNICODE",
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "WIN32_LEAN_AND_MEAN"
      ],
      "libraries": [
        "Advapi32.lib",
        "Bcrypt.lib"
      ],
      "conditions": [
        [
          "OS=='win' and target_arch=='x64'",
          {
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": [
                  "/permissive-",
                  "/sdl",
                  "/guard:cf",
                  "/utf-8"
                ],
                "AdditionalOptions!": [
                  "-std:c++20"
                ],
                "BufferSecurityCheck": "true",
                "CompileAs": "2",
                "ExceptionHandling": "1",
                "LanguageStandard": "stdcpp17",
                "Optimization": "2",
                "RuntimeLibrary": "0",
                "RuntimeTypeInfo": "false",
                "WarningLevel": "4",
                "WarnAsError": "true",
                "WholeProgramOptimization": "true"
              },
              "VCLinkerTool": {
                "AdditionalOptions": [
                  "/guard:cf",
                  "/DYNAMICBASE",
                  "/NXCOMPAT",
                  "/HIGHENTROPYVA",
                  "/Brepro",
                  "/INCREMENTAL:NO",
                  "/OPT:REF",
                  "/OPT:ICF"
                ],
                "GenerateDebugInformation": "false",
                "TargetMachine": "17"
              }
            }
          },
          {
            "type": "none"
          }
        ]
      ]
    },
    {
      "target_name": "impact_atlas_windows_handle_inheritance_harness",
      "type": "executable",
      "sources": [
        "test/handle_inheritance_harness.cc"
      ],
      "include_dirs": [
        "src"
      ],
      "defines": [
        "NOMINMAX",
        "UNICODE",
        "_UNICODE",
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "WIN32_LEAN_AND_MEAN"
      ],
      "conditions": [
        [
          "OS=='win' and target_arch=='x64'",
          {
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": [
                  "/permissive-",
                  "/sdl",
                  "/guard:cf",
                  "/utf-8"
                ],
                "AdditionalOptions!": [
                  "-std:c++20"
                ],
                "BufferSecurityCheck": "true",
                "CompileAs": "2",
                "ExceptionHandling": "1",
                "LanguageStandard": "stdcpp17",
                "Optimization": "2",
                "RuntimeLibrary": "0",
                "RuntimeTypeInfo": "false",
                "WarningLevel": "4",
                "WarnAsError": "true",
                "WholeProgramOptimization": "true"
              },
              "VCLinkerTool": {
                "AdditionalOptions": [
                  "/guard:cf",
                  "/DYNAMICBASE",
                  "/NXCOMPAT",
                  "/HIGHENTROPYVA",
                  "/Brepro",
                  "/INCREMENTAL:NO",
                  "/OPT:REF",
                  "/OPT:ICF"
                ],
                "GenerateDebugInformation": "false",
                "TargetMachine": "17"
              }
            }
          },
          {
            "type": "none"
          }
        ]
      ]
    },
    {
      "target_name": "impact_atlas_windows_store_harness",
      "type": "loadable_module",
      "sources": [
        "src/addon.cc",
        "src/ancestor_policy.cc",
        "src/pin_store.cc",
        "src/support_probe.cc"
      ],
      "include_dirs": [
        "src"
      ],
      "defines": [
        "IMPACT_ATLAS_TEST_STORE_HARNESS=1",
        "NAPI_VERSION=10",
        "NOMINMAX",
        "UNICODE",
        "_UNICODE",
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "WIN32_LEAN_AND_MEAN"
      ],
      "libraries": [
        "Advapi32.lib",
        "Bcrypt.lib"
      ],
      "conditions": [
        [
          "OS=='win' and target_arch=='x64'",
          {
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": [
                  "/permissive-",
                  "/sdl",
                  "/guard:cf",
                  "/utf-8"
                ],
                "AdditionalOptions!": [
                  "-std:c++20"
                ],
                "BufferSecurityCheck": "true",
                "CompileAs": "2",
                "EnableEnhancedInstructionSet": "0",
                "ExceptionHandling": "1",
                "FavorSizeOrSpeed": "1",
                "LanguageStandard": "stdcpp17",
                "Optimization": "2",
                "RuntimeLibrary": "0",
                "RuntimeTypeInfo": "false",
                "WarningLevel": "4",
                "WarnAsError": "true",
                "WholeProgramOptimization": "true"
              },
              "VCLinkerTool": {
                "AdditionalOptions": [
                  "/guard:cf",
                  "/DYNAMICBASE",
                  "/NXCOMPAT",
                  "/HIGHENTROPYVA",
                  "/Brepro",
                  "/INCREMENTAL:NO",
                  "/OPT:REF",
                  "/OPT:ICF"
                ],
                "DataExecutionPrevention": "2",
                "EnableCOMDATFolding": "2",
                "GenerateDebugInformation": "false",
                "LinkIncremental": "1",
                "OptimizeReferences": "2",
                "RandomizedBaseAddress": "2",
                "TargetMachine": "17"
              }
            }
          },
          {
            "type": "none"
          }
        ]
      ]
    }
  ]
}

cmake_minimum_required(VERSION 3.20)
project(pi_boring_fetch C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_C_STANDARD 11)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

# --- BoringSSL (static, no tests/tools) ------------------------------------
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
# Emscripten has no use for host assembly (and rejects its flags); the C
# implementations are used instead.
set(OPENSSL_NO_ASM ON CACHE BOOL "" FORCE)
add_subdirectory(vendor/boringssl EXCLUDE_FROM_ALL)

add_library(bfcore STATIC src/ssl_core.cpp)
target_include_directories(bfcore PUBLIC src vendor/boringssl/include)
target_link_libraries(bfcore PUBLIC ssl crypto)
# BoringSSL adds -fvisibility=hidden to the directory scope; restore default
# visibility for our exports (the WASM export list also forces them).
if(NOT MSVC)
  target_compile_options(bfcore PRIVATE -fvisibility=default)
endif()

# The only supported build is WebAssembly via the Emscripten toolchain
# (scripts/build-wasm.mjs); there is no native addon.
if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "pi-boring-fetch builds only for WebAssembly. Use scripts/build-wasm.mjs.")
endif()

# --- WebAssembly build ----------------------------------------------------
# Configure with Emscripten's toolchain file; output bfcore.mjs + bfcore.wasm
# loaded by src/tls/engine.ts. Same ssl_core.cpp, no N-API, no sockets:
# JS pumps ciphertext between a TCP socket and this module via memory BIOs.
add_executable(bf_wasm src/wasm_entry.cpp)
target_link_libraries(bf_wasm PRIVATE bfcore)
set_target_properties(bf_wasm PROPERTIES OUTPUT_NAME "bfcore" SUFFIX ".mjs")
target_link_options(bf_wasm PRIVATE
  --no-entry
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  "-sEXPORTED_FUNCTIONS=['_malloc','_free','_bf_set_ca_bundle','_bf_create','_bf_destroy','_bf_status','_bf_feed','_bf_write_plain','_bf_read_plain','_bf_pending_cipher','_bf_take_cipher','_bf_shutdown','_bf_error','_bf_alpn','_bf_tls_version','_bf_verify_result','_bf_version']"
  "-sEXPORTED_RUNTIME_METHODS=['ccall','cwrap','UTF8ToString','stringToUTF8','lengthBytesUTF8','HEAPU8']"
  -O3
)

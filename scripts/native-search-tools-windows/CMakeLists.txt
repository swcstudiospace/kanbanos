cmake_minimum_required(VERSION 3.21)

cmake_policy(SET CMP0091 NEW)
project(kanbanos_native_ugrep LANGUAGES C CXX)

if(NOT MSVC)
  message(FATAL_ERROR "KanbanOS Windows ugrep must be built with MSVC")
endif()

foreach(source_name UGREP PCRE2 ZLIB BZIP2 ZSTD BROTLI)
  if(NOT DEFINED KANBANOS_${source_name}_SOURCE_DIR)
    message(FATAL_ERROR "Missing KANBANOS_${source_name}_SOURCE_DIR")
  endif()
endforeach()

if(NOT DEFINED KANBANOS_UGREP_OUTPUT_DIR)
  message(FATAL_ERROR "Missing KANBANOS_UGREP_OUTPUT_DIR")
endif()

set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)

# 随机构建目录不能进入最终 PE，否则同版本工具无法跨 CLI 复用同一份 runtime cache。
if(DEFINED KANBANOS_BUILD_PATH)
  add_compile_options("/pathmap:${KANBANOS_BUILD_PATH}=kanbanos-native-search")
endif()

set(BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_8 ON CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_16 OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_32 OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2GREP OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(PCRE2_SHOW_REPORT OFF CACHE BOOL "" FORCE)
set(PCRE2_STATIC_RUNTIME ON CACHE BOOL "" FORCE)
set(PCRE2_SUPPORT_JIT ON CACHE BOOL "" FORCE)
add_subdirectory("${KANBANOS_PCRE2_SOURCE_DIR}" pcre2 EXCLUDE_FROM_ALL)

set(SKIP_INSTALL_ALL ON CACHE BOOL "" FORCE)
add_subdirectory("${KANBANOS_ZLIB_SOURCE_DIR}" zlib EXCLUDE_FROM_ALL)

add_library(kanbanos_bzip2 STATIC
  "${KANBANOS_BZIP2_SOURCE_DIR}/blocksort.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/huffman.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/crctable.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/randtable.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/compress.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/decompress.c"
  "${KANBANOS_BZIP2_SOURCE_DIR}/bzlib.c"
)
target_compile_definitions(kanbanos_bzip2 PRIVATE _CRT_SECURE_NO_WARNINGS)
target_include_directories(kanbanos_bzip2 PUBLIC "${KANBANOS_BZIP2_SOURCE_DIR}")

set(ZSTD_BUILD_CONTRIB OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_SHARED OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_STATIC ON CACHE BOOL "" FORCE)
set(ZSTD_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(ZSTD_USE_STATIC_RUNTIME ON CACHE BOOL "" FORCE)
add_subdirectory("${KANBANOS_ZSTD_SOURCE_DIR}/build/cmake" zstd EXCLUDE_FROM_ALL)

set(BROTLI_BUNDLED_MODE ON CACHE BOOL "" FORCE)
add_subdirectory("${KANBANOS_BROTLI_SOURCE_DIR}" brotli EXCLUDE_FROM_ALL)

set(KANBANOS_VIIZ_SOURCE_DIR "${KANBANOS_UGREP_SOURCE_DIR}/lzma/C")
add_library(kanbanos_viiz STATIC
  "${KANBANOS_VIIZ_SOURCE_DIR}/viizip.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zAlloc.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zArcIn.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zBuf.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zBuf2.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zCrc.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zCrcOpt.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zDec.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zFile.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/7zStream.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Bcj2.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Bra.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Bra86.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/BraIA64.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/CpuArch.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Delta.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Lzma2Dec.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/LzmaDec.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Ppmd7.c"
  "${KANBANOS_VIIZ_SOURCE_DIR}/Ppmd7Dec.c"
)
target_compile_definitions(kanbanos_viiz PRIVATE
  Z7_PPMD_SUPPORT
  Z7_EXTRACT_ONLY
  NDEBUG
  _CRT_SECURE_NO_WARNINGS
)
target_include_directories(kanbanos_viiz PUBLIC "${KANBANOS_VIIZ_SOURCE_DIR}")

set(KANBANOS_REFLEX_SOURCES
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/block_scripts.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/composer.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/convert.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/debug.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/error.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/input.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/language_scripts.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/letter_case.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/letter_scripts.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/matcher.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/pattern.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/posix.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/simd.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/unicode.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/lib/utf8.cpp"
)

add_library(kanbanos_reflex STATIC ${KANBANOS_REFLEX_SOURCES})
target_compile_definitions(kanbanos_reflex PRIVATE WITH_NO_CODEGEN)

add_executable(ugrep
  "${KANBANOS_UGREP_SOURCE_DIR}/src/ugrep.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/cnf.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/glob.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/output.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/query.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/screen.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/stats.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/vkey.cpp"
  "${KANBANOS_UGREP_SOURCE_DIR}/src/zopen.c"
)

add_library(kanbanos_ugrep_contract INTERFACE)
target_compile_definitions(kanbanos_ugrep_contract INTERFACE
  HAVE_LIBBROTLI
  HAVE_LIBBZ2
  HAVE_LIBZ
  HAVE_LIBZSTD
  HAVE_PCRE2
  NDEBUG
  PCRE2_STATIC
  WITH_COLOR
  WITH_NO_INDENT
  _CONSOLE
  _CRT_NONSTDC_NO_WARNINGS
  _CRT_SECURE_NO_WARNINGS
)
if(CMAKE_GENERATOR_PLATFORM STREQUAL "ARM64")
  target_compile_definitions(kanbanos_ugrep_contract INTERFACE HAVE_NEON)
else()
  target_compile_definitions(kanbanos_ugrep_contract INTERFACE HAVE_SSE2)
endif()
target_compile_features(kanbanos_ugrep_contract INTERFACE cxx_std_17)
# ugrep 固定源码是无 BOM UTF-8；中文 Windows 按 CP936 解析时会触发 C4819/C1070，并改写 UTF-8 字符串字面量。
target_compile_options(kanbanos_ugrep_contract INTERFACE
  /utf-8
  $<$<COMPILE_LANGUAGE:CXX>:/EHsc>
)
target_include_directories(kanbanos_ugrep_contract INTERFACE
  "${KANBANOS_UGREP_SOURCE_DIR}/include"
  "${KANBANOS_UGREP_SOURCE_DIR}/src"
  "${KANBANOS_VIIZ_SOURCE_DIR}"
)

target_link_libraries(kanbanos_reflex PRIVATE kanbanos_ugrep_contract pcre2-8-static)
target_link_libraries(ugrep PRIVATE
  kanbanos_ugrep_contract
  kanbanos_reflex
  kanbanos_viiz
  pcre2-8-static
  zlibstatic
  kanbanos_bzip2
  libzstd_static
  brotlienc
  brotlidec
  brotlicommon
)
target_link_options(ugrep PRIVATE /Brepro)
set_target_properties(ugrep PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${KANBANOS_UGREP_OUTPUT_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${KANBANOS_UGREP_OUTPUT_DIR}"
)

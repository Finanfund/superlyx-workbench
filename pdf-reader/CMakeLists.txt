cmake_minimum_required(VERSION 3.21)
project(SuperLyXPdfReader VERSION 0.1.0 LANGUAGES CXX)

find_package(Qt6 6.8 REQUIRED COMPONENTS Widgets Pdf PrintSupport)
find_package(qpdf 12.4 CONFIG REQUIRED)
qt_standard_project_setup()

set(default_renderer_dir "${CMAKE_CURRENT_SOURCE_DIR}/../lyx/src/frontends/qt")
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/renderer/PdfPreviewRenderer.h")
    set(default_renderer_dir "${CMAKE_CURRENT_SOURCE_DIR}/renderer")
endif()
set(PDF_READER_RENDERER_DIR "${default_renderer_dir}" CACHE PATH
    "Directory containing the shared LyX PDF preview sources")
if(NOT EXISTS "${PDF_READER_RENDERER_DIR}/PdfPreviewRenderer.h"
   OR NOT EXISTS "${PDF_READER_RENDERER_DIR}/PdfPaperSettings.cpp"
   OR NOT EXISTS "${PDF_READER_RENDERER_DIR}/PdfTextSelection.cpp"
   OR NOT EXISTS "${PDF_READER_RENDERER_DIR}/PdfFormulaSelection.cpp")
    message(FATAL_ERROR "The shared PDF preview sources are missing. Set PDF_READER_RENDERER_DIR to the LyX Qt source directory.")
endif()

qt_add_executable(SuperLyXPdfReader WIN32
    src/main.cpp
    src/PdfAnnotations.cpp
    src/PdfAnnotations.h
    src/PdfCanvas.cpp
    src/PdfCanvas.h
    "${PDF_READER_RENDERER_DIR}/PdfFormulaSelection.cpp"
    "${PDF_READER_RENDERER_DIR}/PdfFormulaSelection.h"
    "${PDF_READER_RENDERER_DIR}/PdfTextSelection.cpp"
    "${PDF_READER_RENDERER_DIR}/PdfTextSelection.h"
    src/PdfHighlights.cpp
    src/PdfHighlights.h
    src/PdfPrinting.cpp
    src/PdfPrinting.h
    "${PDF_READER_RENDERER_DIR}/PdfPaperSettings.cpp"
    "${PDF_READER_RENDERER_DIR}/PdfPaperSettings.h"
    src/ReaderWindow.cpp
    src/ReaderWindow.h
)
qt_add_resources(SuperLyXPdfReader reader_icon
    PREFIX "/"
    FILES assets/superlyx-pdf-reader.png
)
if(WIN32)
    enable_language(RC)
    target_sources(SuperLyXPdfReader PRIVATE assets/reader-icon.rc)
    target_include_directories(SuperLyXPdfReader PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/assets")
endif()
target_compile_features(SuperLyXPdfReader PRIVATE cxx_std_20)
target_compile_definitions(SuperLyXPdfReader PRIVATE SUPERLYX_PDF_READER_BUILD)
target_include_directories(SuperLyXPdfReader PRIVATE "${PDF_READER_RENDERER_DIR}")
target_link_libraries(SuperLyXPdfReader PRIVATE Qt6::Widgets Qt6::Pdf Qt6::PrintSupport qpdf::libqpdf)
if(BUILD_TESTING)
    enable_testing()
    add_executable(check_pdf_colors tests/check_pdf_colors.cpp)
    target_compile_features(check_pdf_colors PRIVATE cxx_std_20)
    target_include_directories(check_pdf_colors PRIVATE "${PDF_READER_RENDERER_DIR}")
    target_link_libraries(check_pdf_colors PRIVATE Qt6::Gui)
    add_test(NAME pdf_colors COMMAND check_pdf_colors)
endif()
if(MSVC)
    target_compile_options(SuperLyXPdfReader PRIVATE /utf-8)
endif()

install(TARGETS SuperLyXPdfReader RUNTIME DESTINATION .)
if(WIN32)
    get_target_property(qpdf_library_type qpdf::libqpdf TYPE)
    if(qpdf_library_type STREQUAL "SHARED_LIBRARY")
        install(IMPORTED_RUNTIME_ARTIFACTS qpdf::libqpdf RUNTIME DESTINATION .)
        install(FILES licenses/QPDF.txt DESTINATION .)
    endif()
endif()

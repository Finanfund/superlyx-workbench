# This file is part of LyX, the document processor.
# Licence details can be found in the file COPYING.
#
# Copyright (c) 2013 Kornel Benko, <kornel@lyx.org>

project(testFrontends)

add_executable(wheel_scroll wheel_scroll.cpp)
qt_use_modules(wheel_scroll Core Gui)
set_target_properties(wheel_scroll PROPERTIES FOLDER "tests/frontends")
add_dependencies(lyx_run_tests wheel_scroll)
add_test(NAME frontends/wheel_scroll COMMAND wheel_scroll)
if(WIN32)
  set_tests_properties(frontends/wheel_scroll PROPERTIES
    ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:${QtVal}::Core>")
endif()

set(TESTS "test_biblio")

add_executable(biblio biblio.cpp)
target_link_libraries(biblio)
add_dependencies(lyx_run_tests biblio)
set_target_properties(biblio PROPERTIES FOLDER "tests/frontends")

if (${LYX_DEBUG_SANITIZE} MATCHES "ADDRESS")
  handle_source_option("CXX" ${TOP_SRC_DIR}/src/frontends/tests/biblio.cpp -Wno-maybe-uninitialized)
endif()
foreach(tst ${TESTS})
  add_test(NAME "frontends/${tst}"
    COMMAND ${CMAKE_COMMAND}
      -Dbiblio=$<TARGET_FILE:biblio>
      -Dsaved_data=${TOP_SRC_DIR}/src/frontends/tests/regfiles/biblio
      -P ${TOP_SRC_DIR}/src/frontends/tests/${tst}.cmake)
endforeach()

if(Qt6Core_FOUND)
  add_executable(preview_language preview_language.cpp)
  qt_use_modules(preview_language Core)
  set_target_properties(preview_language PROPERTIES FOLDER "tests/frontends")
  add_dependencies(lyx_run_tests preview_language)
  add_test(NAME frontends/preview_language COMMAND preview_language)
  if(WIN32)
    set_tests_properties(frontends/preview_language PROPERTIES
      ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:Qt6::Core>")
  endif()

  add_executable(pdf_build_watch pdf_build_watch.cpp)
  qt_use_modules(pdf_build_watch Core)
  set_target_properties(pdf_build_watch PROPERTIES FOLDER "tests/frontends")
  add_dependencies(lyx_run_tests pdf_build_watch)
  add_test(NAME frontends/pdf_build_watch COMMAND pdf_build_watch)
  if(WIN32)
    set_tests_properties(frontends/pdf_build_watch PROPERTIES
      ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:Qt6::Core>")
  endif()

  add_executable(scroll_raster scroll_raster.cpp)
  qt_use_modules(scroll_raster Core Gui)
  set_target_properties(scroll_raster PROPERTIES FOLDER "tests/frontends")
  add_dependencies(lyx_run_tests scroll_raster)
  add_test(NAME frontends/scroll_raster COMMAND scroll_raster)
  if(WIN32)
    set_tests_properties(frontends/scroll_raster PROPERTIES
      ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:Qt6::Core>")
  endif()

  add_executable(pdf_preview_controls pdf_preview_controls.cpp)
  qt_use_modules(pdf_preview_controls Core Gui Widgets)
  set_target_properties(pdf_preview_controls PROPERTIES FOLDER "tests/frontends")
  add_dependencies(lyx_run_tests pdf_preview_controls)
  add_test(NAME frontends/pdf_preview_controls COMMAND pdf_preview_controls -platform offscreen)
  if(WIN32)
    set_tests_properties(frontends/pdf_preview_controls PROPERTIES
      ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:Qt6::Core>")
  endif()
endif()

add_executable(managed_asset managed_asset.cpp ../qt/SuperLyxManagedAsset.cpp)
if(Qt6Core_FOUND)
  qt_use_modules(managed_asset Core Gui Pdf)
else()
  qt_use_modules(managed_asset Core Gui)
endif()
set_target_properties(managed_asset PROPERTIES FOLDER "tests/frontends")
add_dependencies(lyx_run_tests managed_asset)
if(WIN32)
  add_test(NAME frontends/managed_asset COMMAND ${CMAKE_COMMAND} -E env
    "PATH=$<TARGET_FILE_DIR:${QtVal}::Core>;$ENV{PATH}" "$<TARGET_FILE:managed_asset>")
else()
  add_test(NAME frontends/managed_asset COMMAND managed_asset)
endif()

add_executable(live_editing_history live_editing_history.cpp ../qt/LiveEditingHistory.cpp)
qt_use_modules(live_editing_history Core)
set_target_properties(live_editing_history PROPERTIES FOLDER "tests/frontends")
add_dependencies(lyx_run_tests live_editing_history)
if(WIN32)
  add_test(NAME frontends/live_editing_history COMMAND ${CMAKE_COMMAND} -E env
    "PATH=$<TARGET_FILE_DIR:${QtVal}::Core>;$ENV{PATH}" "$<TARGET_FILE:live_editing_history>")
else()
  add_test(NAME frontends/live_editing_history COMMAND live_editing_history)
endif()

add_executable(model_assist_prompt model_assist_prompt.cpp)
qt_use_modules(model_assist_prompt Core)
set_target_properties(model_assist_prompt PROPERTIES FOLDER "tests/frontends")
add_dependencies(lyx_run_tests model_assist_prompt)
add_test(NAME frontends/model_assist_prompt COMMAND model_assist_prompt)
if(WIN32)
  set_tests_properties(frontends/model_assist_prompt PROPERTIES
    ENVIRONMENT_MODIFICATION "PATH=path_list_prepend:$<TARGET_FILE_DIR:${QtVal}::Core>")
endif()

# Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

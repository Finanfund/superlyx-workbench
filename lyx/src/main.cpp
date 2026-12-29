/**
 * \file main.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Lars Gullik Bjønnes
 * \author Jean Marc Lasgouttes
 *
 * Full author contact details are available in file CREDITS.
 */

#include <config.h>

#include "LyX.h"

#include "support/debug.h"
#include "support/os.h"

#include <iostream>
#ifdef HAVE_IOS
#include <ios>
#endif

#ifdef WIN32
#include <Windows.h>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#endif


using namespace std;

#ifdef WIN32
namespace {

// A staged installation is self-identifying. Upstream test binaries and
// headless commands can still select any user or system directory explicitly.
void configureSuperLyX()
{
	wchar_t imagePath[32768];
	DWORD const imageLength = GetModuleFileNameW(nullptr, imagePath, DWORD(sizeof(imagePath) / sizeof(*imagePath)));
	if (!imageLength || imageLength >= sizeof(imagePath) / sizeof(*imagePath))
		return;
	QFileInfo const executable(QString::fromWCharArray(imagePath, int(imageLength)));
	QDir const bin = executable.absoluteDir();
	QFile marker(bin.filePath(QStringLiteral("superlyx-install.json")));
	if (!marker.open(QIODevice::ReadOnly) || marker.size() > 4096)
		return;
	QJsonObject const configuration = QJsonDocument::fromJson(marker.readAll()).object();
	if (configuration.value(QStringLiteral("schemaVersion")).toInt() != 1)
		return;

	QString const local = qEnvironmentVariable("LOCALAPPDATA",
		QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation));
	if (local.isEmpty())
		return;
	QDir const appRoot(QDir(local).filePath(QStringLiteral("SuperLyXCommunity")));
	QDir const install(QDir::cleanPath(bin.filePath(QStringLiteral(".."))));
	auto configuredDirectory = [](char const * variable, QString const & fallback) {
		QString const value = qEnvironmentVariable(variable);
		return QDir::isAbsolutePath(value) ? QDir::cleanPath(value) : fallback;
	};
	QString const profile = configuredDirectory("WORKBENCH_LYX_USER_ROOT",
		appRoot.filePath(QStringLiteral("LyXProfile")));
	QString const configuredRuntime = configuration.value(QStringLiteral("runtimeRoot")).toString();
	QString const installedRuntime = QDir::isAbsolutePath(configuredRuntime)
		? QDir::cleanPath(configuredRuntime) : appRoot.filePath(QStringLiteral("Workbench"));
	QString const runtime = configuredDirectory("SUPERLYX_RUNTIME_ROOT",
		configuredDirectory("WORKBENCH_RUNTIME_ROOT", installedRuntime));
	QString const installedDiscovery = appRoot.filePath(QStringLiteral("LiveEditing"));
	QString const discovery = configuredDirectory("LYX_LIVE_EDITING_DIRECTORY",
		installedDiscovery);

	QDir().mkpath(profile);
	qputenv("SUPERLYX_MODE", "1");
	qputenv("SUPERLYX_RUNTIME_ROOT", runtime.toUtf8());
	qputenv("WORKBENCH_RUNTIME_ROOT", runtime.toUtf8());
	qputenv("WORKBENCH_LYX_USER_ROOT", profile.toUtf8());
	qputenv("WORKBENCH_LYX_EXE", executable.absoluteFilePath().toUtf8());
	qputenv("WORKBENCH_PORT", "0");
	qputenv("WORKBENCH_SUPERVISED", "0");
	QString const node = install.filePath(QStringLiteral("runtime/node.exe"));
	qputenv("SUPERLYX_NODE_EXE", node.toUtf8());
	qputenv("SUPERLYX_WORKBENCH_MAIN",
		QDir::cleanPath(install.filePath(QStringLiteral("../workbench/src/main.mjs"))).toUtf8());
	qputenv(LYX_USERDIR_VER, profile.toUtf8());
	qputenv(LYX_DIR_VER, install.filePath(QStringLiteral("Resources")).toUtf8());
	qputenv("LYX_LIVE_EDITING_DIRECTORY", discovery.toUtf8());
}

} // namespace
#endif


int main(int argc, char * argv[])
{
#ifdef HAVE_IOS
	ios_base::sync_with_stdio(false);
#endif

#ifdef WIN32
	// A parent process may supply pipes/files for batch diagnostics. Attaching
	// a console and reopening CONOUT$ would silently disconnect those pipes.
	auto redirected = [](DWORD id) {
		HANDLE const handle = GetStdHandle(id);
		DWORD const type = handle && handle != INVALID_HANDLE_VALUE
			? GetFileType(handle) : FILE_TYPE_UNKNOWN;
		return type == FILE_TYPE_PIPE || type == FILE_TYPE_DISK;
	};
	bool const output_redirected = redirected(STD_OUTPUT_HANDLE);
	bool const error_redirected = redirected(STD_ERROR_HANDLE);
	if (AttachConsole(ATTACH_PARENT_PROCESS)) {
		if (!output_redirected)
			freopen("CONOUT$", "w", stdout);
		if (!error_redirected)
			freopen("CONOUT$", "w", stderr);
	}
	SetConsoleOutputCP(CP_UTF8);
	configureSuperLyX();
#endif

	// To avoid ordering of global object problems with some
	// stdlibs we do the initialization here, but still as
	// early as possible.
	lyx::lyxerr.setStream(cerr);

	lyx::support::os::init(argc, &argv);

	lyx::LyX the_lyx_instance;

	return the_lyx_instance.exec(argc, argv);
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

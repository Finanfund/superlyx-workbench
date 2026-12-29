/**
 * \file GuiProjectDashboard.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#ifndef GUI_PROJECT_DASHBOARD_H
#define GUI_PROJECT_DASHBOARD_H

#include <QWidget>

#include <functional>
#include <memory>

class QToolButton;

namespace lyx {
namespace frontend {

class GuiProjectDashboard : public QWidget {
public:
	GuiProjectDashboard();
	~GuiProjectDashboard() override;

	void showDashboard();
#ifdef Q_OS_WIN
	static void registerManagedEditor(QWidget * editor);
#endif
	static void configureSyncButton(QToolButton * button, std::function<void()> start);
	static constexpr int syncCheckpoints = 6;
	struct SyncResult {
		bool localUpdated;
		QString message;
		bool failed = false;
		bool needsManual = false;
	};
	enum class AutoSyncState { Unchanged, Changed, ManualRequired, Failed };
	using SyncProgress = std::function<void(QString const &, int)>;
	using SyncCompletion = std::function<void(SyncResult const &)>;
	using SyncAdoption = std::function<void(QString const &)>;
	using AutoSyncCheck = std::function<void(AutoSyncState, QString const &)>;
	static void startNativeSync(QWidget * parent, QString const & baseUrl,
		QString const & projectId, QString const & launchId,
		QByteArray const & capability, QString const & expectedDiskSha256,
		SyncProgress progress, SyncAdoption adopt, SyncCompletion completion,
		bool automatic = false);
	static void checkNativeAutoSync(QWidget * parent, QString const & baseUrl,
		QString const & projectId, QString const & launchId,
		QByteArray const & capability, AutoSyncCheck completion);

protected:
	void changeEvent(QEvent * event) override;

private:
	struct Private;
	std::unique_ptr<Private> d;
};

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

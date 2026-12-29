/**
 * \file GuiProjectDashboard.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#include <config.h>

#include "GuiProjectDashboard.h"
#include "PaintedIcon.h"
#include "PdfRenderLimits.h"
#include "SuperLyxConflictDialog.h"
#include "qt_helpers.h"

#include <QAction>
#include <QApplication>
#include <QBuffer>
#include <QByteArray>
#include <QDateTime>
#include <QDesktopServices>
#include <QDialog>
#include <QDialogButtonBox>
#include <QDir>
#include <QElapsedTimer>
#include <QEvent>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QFormLayout>
#include <QHBoxLayout>
#include <QHeaderView>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QLocale>
#include <QMenu>
#include <QMessageBox>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QPainter>
#include <QPainterPath>
#include <QPlainTextEdit>
#include <QPointer>
#include <QProcess>
#include <QPushButton>
#include <QScrollArea>
#include <QScrollBar>
#include <QSet>
#include <QShortcut>
#include <QSignalBlocker>
#include <QSpinBox>
#include <QStyle>
#include <QStyleOptionViewItem>
#include <QTemporaryFile>
#include <QTimer>
#include <QToolButton>
#include <QTreeWidget>
#include <QUrl>
#include <QUrlQuery>
#include <QUuid>
#include <QVBoxLayout>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include <QPdfDocument>
#endif
#ifdef Q_OS_WIN
#include "GuiApplication.h"
#include <QCryptographicHash>
#include <QFutureWatcher>
#include <QSystemTrayIcon>
#include <QThread>
#include <QtConcurrentRun>
#include <windows.h>
#endif

#include <utility>

#include "FuncRequest.h"
#include "LyX.h"

namespace lyx {
namespace frontend {
namespace {

#ifdef Q_OS_WIN
// Managed editors run independently of the dashboard. Tag only their main
// windows, scoped to the same installation and Workbench profile.
QString editorWindowTag()
{
	QString const identity = QCoreApplication::applicationFilePath() + QLatin1Char('|')
		+ qEnvironmentVariable("WORKBENCH_LYX_USER_ROOT") + QLatin1Char('|')
		+ qEnvironmentVariable("SUPERLYX_RUNTIME_ROOT");
	return QStringLiteral("SuperLyX.Editor.") + QString::fromLatin1(
		QCryptographicHash::hash(identity.toCaseFolded().toUtf8(), QCryptographicHash::Sha256).toHex());
}

struct EditorWindows {
	std::wstring tag = editorWindowTag().toStdWString();
	QList<HWND> handles;

	static BOOL CALLBACK collect(HWND hwnd, LPARAM param)
	{
		auto & editors = *reinterpret_cast<EditorWindows *>(param);
		DWORD pid = 0;
		GetWindowThreadProcessId(hwnd, &pid);
		if (pid != GetCurrentProcessId() && IsWindowVisible(hwnd)
		    && GetPropW(hwnd, editors.tag.c_str()))
			editors.handles.append(hwnd);
		return TRUE;
	}

	bool requestClose()
	{
		if (!EnumWindows(collect, reinterpret_cast<LPARAM>(this)))
			return false;
		for (HWND hwnd : handles) {
			if (!GetPropW(hwnd, tag.c_str()))
				continue;
			if (!IsWindowEnabled(hwnd))
				return false;
			// Qt can defer the close event until after WM_CLOSE returns.
			// Wait on this worker, allowing time for the native lease release.
			// A modal save prompt disables its owner until the user decides.
			if (!PostMessageW(hwnd, WM_CLOSE, 0, 0))
				return false;
			QElapsedTimer wait;
			wait.start();
			while (GetPropW(hwnd, tag.c_str()) && IsWindowVisible(hwnd)) {
				if (!IsWindowEnabled(hwnd))
					wait.restart();
				else if (wait.hasExpired(3000))
					return false;
				QThread::msleep(25);
			}
		}
		return true;
	}
};
#endif

QString field(QJsonObject const & object, char const * name)
{
	return object.value(QString::fromLatin1(name)).toString();
}


QJsonObject objectField(QJsonObject const & object, char const * name)
{
	return object.value(QString::fromLatin1(name)).toObject();
}


QString projectRoute(QString const & projectId)
{
	return QStringLiteral("/api/projects/") + QString::fromLatin1(QUrl::toPercentEncoding(projectId));
}


QString localTime(QString const & date)
{
	QDateTime const value = QDateTime::fromString(date, Qt::ISODate);
	return value.isValid() ? QLocale().toString(value.toLocalTime(), QLocale::ShortFormat) : QString();
}


QDateTime lastSync(QJsonObject const & project)
{
	QDateTime latest;
	for (QJsonValue const item : project.value(QStringLiteral("tasks")).toArray()) {
		QJsonObject const task = item.toObject();
		if (field(task, "source") != QStringLiteral("sync:execute")
		    || field(task, "status") != QStringLiteral("complete"))
			continue;
		QDateTime const finished = QDateTime::fromString(field(task, "completedAt"), Qt::ISODate);
		if (finished.isValid() && (!latest.isValid() || finished > latest))
			latest = finished;
	}
	QJsonObject const candidate = objectField(project, "reconciliationCandidate");
	QJsonObject const proof = objectField(objectField(candidate, "metadata"), "syncMergeProof");
	if (field(candidate, "state") == QStringLiteral("adopted")
	    && field(proof, "workflow") == QStringLiteral("overleaf-to-lyx")) {
		QDateTime const adopted = QDateTime::fromString(field(candidate, "adoptedAt"), Qt::ISODate);
		if (adopted.isValid() && (!latest.isValid() || adopted > latest))
			latest = adopted;
	}
	return latest.toLocalTime();
}


QString syncTimeLabel(QDateTime const & stamp)
{
	if (!stamp.isValid())
		return qt_("Unknown");
	QDate const today = QDate::currentDate();
	QString const time = stamp.time().toString(QStringLiteral("HH:mm"));
	if (stamp.date() == today)
		return qt_("Today, %1").arg(time);
	if (stamp.date() == today.addDays(-1))
		return qt_("Yesterday, %1").arg(time);
	return QLocale().toString(stamp, QLocale::ShortFormat);
}


enum class DashboardGlyph { Document, Add, Refresh };

QIcon dashboardIcon(DashboardGlyph glyph, QColor const & color, QColor const & disabled)
{
	return paintedIcon(QSize(24, 24), [glyph, color, disabled](QPainter & painter,
		QSize const & size, QIcon::Mode mode, QIcon::State) {
		painter.scale(size.width() / 24.0, size.height() / 24.0);
		painter.setRenderHint(QPainter::Antialiasing);
		QColor const & stroke = mode == QIcon::Disabled ? disabled : color;
		painter.setPen(QPen(stroke, 1.65, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
		QPainterPath path;
		switch (glyph) {
		case DashboardGlyph::Document:
			path.moveTo(5, 2.5);
			path.lineTo(14, 2.5);
			path.lineTo(20, 8.5);
			path.lineTo(20, 21.5);
			path.lineTo(5, 21.5);
			path.closeSubpath();
			path.moveTo(14, 2.5);
			path.lineTo(14, 8.5);
			path.lineTo(20, 8.5);
			break;
		case DashboardGlyph::Add:
			path.moveTo(12, 4);
			path.lineTo(12, 20);
			path.moveTo(4, 12);
			path.lineTo(20, 12);
			break;
		case DashboardGlyph::Refresh:
			path.arcMoveTo(QRectF(4, 4, 16, 16), 28);
			path.arcTo(QRectF(4, 4, 16, 16), 28, 299);
			path.moveTo(20, 4);
			path.lineTo(20, 9);
			path.lineTo(15, 9);
			break;
		}
		painter.drawPath(path);
	});
}


class DashboardProjectList : public QTreeWidget {
public:
	using QTreeWidget::QTreeWidget;

	void setSelectionBorder(QColor const & color) { selectionBorder_ = color; }

protected:
	void drawRow(QPainter * painter, QStyleOptionViewItem const & option, QModelIndex const & index) const override
	{
		QTreeWidget::drawRow(painter, option, index);
		if (!selectionModel()->isRowSelected(index.row(), index.parent()))
			return;
		painter->save();
		painter->setPen(selectionBorder_);
		QRect rect = option.rect;
		rect.setLeft(0);
		rect.setRight(viewport()->width() - 2);
		painter->drawRect(rect.adjusted(0, 0, 0, -1));
		painter->restore();
	}

private:
	QColor selectionBorder_;
};


QUrl loopbackOrigin(QString const & value)
{
	QUrl url(value, QUrl::StrictMode);
	QString const host = url.host();
	if (!url.isValid() || url.scheme() != QStringLiteral("http") || url.port() <= 0
	    || (host != QStringLiteral("127.0.0.1") && host != QStringLiteral("::1"))
	    || !url.userInfo().isEmpty() || url.hasQuery() || url.hasFragment()
	    || (!url.path().isEmpty() && url.path() != QStringLiteral("/")))
		return {};
	url.setPath(QString());
	return url;
}


struct WorkbenchReply {
	QByteArray bytes;
	QJsonObject data;
	QString error;
	int status = 0;

	bool ok() const { return error.isEmpty(); }
};


class WorkbenchClient : public QObject {
public:
	using Callback = std::function<void(WorkbenchReply const &)>;

	explicit WorkbenchClient(QObject * parent)
		: QObject(parent), network_(this) { network_.setProxy(QNetworkProxy::NoProxy); }

	void bindLaunch(QString const & baseUrl, QString const & launchId, QByteArray const & capability)
	{
		origin_ = loopbackOrigin(baseUrl);
		launchId_ = launchId.toUtf8();
		capability_ = capability;
	}

	void open(Callback callback)
	{
		connectElapsed_.start();
		startAttempted_ = false;
		connectService(std::move(callback));
	}

	void get(QString const & path, Callback callback, QUrlQuery const & query = {}, int timeout = 0)
	{
		send("GET", path, {}, std::move(callback), query, timeout);
	}

	void post(QString const & path, QJsonObject const & body, Callback callback)
	{
		send("POST", path, body, std::move(callback));
	}

	void put(QString const & path, QJsonObject const & body, Callback callback)
	{
		send("PUT", path, body, std::move(callback));
	}

private:
	void connectService(Callback callback)
	{
		QString const explicitOrigin = QString::fromUtf8(qgetenv("SUPERLYX_WORKBENCH_URL"));
		if (!explicitOrigin.isEmpty()) {
			origin_ = loopbackOrigin(explicitOrigin);
			if (origin_.isEmpty()) {
				WorkbenchReply result;
				result.error = qt_("The Workbench URL must be a loopback HTTP address with an explicit port.");
				callback(result);
				return;
			}
		} else {
			QString runtime = QString::fromUtf8(qgetenv("SUPERLYX_RUNTIME_ROOT"));
			if (runtime.isEmpty())
				runtime = QString::fromUtf8(qgetenv("WORKBENCH_RUNTIME_ROOT"));
			origin_ = QUrl();
			if (QDir::isAbsolutePath(runtime)) {
				QFile descriptor(QDir(runtime).filePath(QStringLiteral("service.json")));
				if (descriptor.open(QIODevice::ReadOnly) && descriptor.size() < 16384) {
					QJsonObject const state = QJsonDocument::fromJson(descriptor.readAll()).object();
					if (state.value(QStringLiteral("superLyxMode")).toBool())
						origin_ = loopbackOrigin(field(state, "baseUrl"));
				}
			}
			if (origin_.isEmpty()) {
				waitForService(std::move(callback));
				return;
			}
		}
		send("POST", QStringLiteral("/api/session"), {},
			[this, callback](WorkbenchReply const & response) {
				if (response.ok() || response.status != 0)
					callback(response);
				else
					waitForService(callback);
			}, {}, 2200);
	}

	void waitForService(Callback callback)
	{
		if (!startAttempted_ && qgetenv("SUPERLYX_WORKBENCH_URL").isEmpty()) {
			startAttempted_ = true;
			QFileInfo const node(QString::fromUtf8(qgetenv("SUPERLYX_NODE_EXE")));
			QFileInfo const entry(QString::fromUtf8(qgetenv("SUPERLYX_WORKBENCH_MAIN")));
			if (node.isAbsolute() && node.isFile() && entry.isAbsolute() && entry.isFile()) {
				QProcess service;
				service.setProgram(node.absoluteFilePath());
				service.setArguments({entry.absoluteFilePath()});
				service.setWorkingDirectory(entry.absolutePath());
#ifdef Q_OS_WIN
				service.setCreateProcessArgumentsModifier([](QProcess::CreateProcessArguments * arguments) {
					arguments->flags = (arguments->flags & ~CREATE_NEW_CONSOLE) | CREATE_NO_WINDOW;
				});
#endif
				service.startDetached();
			}
		}
		if (connectElapsed_.hasExpired(12000)) {
			WorkbenchReply result;
			result.error = qt_("The local SuperLyX Workbench did not start. Check the installation and try Refresh.");
			callback(result);
			return;
		}
		QTimer::singleShot(300, this, [this, callback] { connectService(callback); });
	}

	void send(QByteArray const & method, QString const & path, QJsonObject const & body,
		Callback callback, QUrlQuery const & query = {}, int timeout = 0)
	{
		if (origin_.isEmpty()) {
			WorkbenchReply result;
			result.error = qt_("Could not connect to the local Workbench.");
			// Match the lifetime and ordering of actual network replies.
			QTimer::singleShot(0, this, [callback, result] { callback(result); });
			return;
		}
		QUrl url = QUrl::fromEncoded(origin_.toEncoded() + path.toUtf8());
		url.setQuery(query);
		QNetworkRequest request(url);
		request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
		if (!launchId_.isEmpty() && !capability_.isEmpty()) {
			request.setRawHeader("X-LyX-Workbench-Launch", launchId_);
			request.setRawHeader("X-LyX-Workbench-Capability", capability_);
			request.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
			request.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
		}
		QNetworkReply * reply = nullptr;
		if (method == "GET") {
			reply = network_.get(request);
		} else {
			request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
			reply = network_.sendCustomRequest(request, method, QJsonDocument(body).toJson(QJsonDocument::Compact));
		}
		if (timeout > 0)
			QTimer::singleShot(timeout, reply, [reply] { if (reply->isRunning()) reply->abort(); });
		connect(reply, &QNetworkReply::finished, this, [reply, callback] {
			WorkbenchReply result;
			result.status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
			result.bytes = reply->readAll();
			QByteArray const contentType = reply->rawHeader("Content-Type");
			if (contentType.contains("json"))
				result.data = QJsonDocument::fromJson(result.bytes).object();
			if (reply->error() != QNetworkReply::NoError || result.status < 200 || result.status >= 300) {
				QJsonObject const error = objectField(result.data, "error");
				result.error = field(error, "message");
				if (result.error.isEmpty())
					result.error = qt_("The local Workbench request failed.");
			}
			reply->deleteLater();
			callback(result);
		});
	}

	QNetworkAccessManager network_;
	QUrl origin_;
	QByteArray launchId_;
	QByteArray capability_;
	QElapsedTimer connectElapsed_;
	bool startAttempted_ = false;
};


class SyncRun : public QObject {
public:
	SyncRun(QWidget * parent, QString const & id, QString const & name,
		GuiProjectDashboard::SyncProgress progress, GuiProjectDashboard::SyncCompletion completion)
		: QObject(parent), owner_(parent), route_(projectRoute(id)), name_(name),
		  progress_(std::move(progress)), completion_(std::move(completion))
	{
		connect(&poll_, &QTimer::timeout, this, [this] {
			if (polling_)
				return;
			polling_ = true;
			QPointer<SyncRun> self(this);
			QString const progressId = progressId_;
			client_->get(route_ + QStringLiteral("/sync"), [self, progressId](WorkbenchReply const & reply) {
				if (!self || !self->poll_.isActive() || self->progressId_ != progressId)
					return;
				self->polling_ = false;
				if (reply.ok())
					self->updateProgress(objectField(reply.data, "operation"));
			}, {}, 5000);
		});
	}

	void start(WorkbenchClient * client)
	{
		client_ = client;
		runSync();
	}

	void startNative(QString const & baseUrl, QString const & launchId, QByteArray const & capability,
		QString const & expectedDiskSha256, GuiProjectDashboard::SyncAdoption adopt, bool automatic)
	{
		client_ = new WorkbenchClient(this);
		client_->bindLaunch(baseUrl, launchId, capability);
		expectedDiskSha256_ = expectedDiskSha256;
		adopt_ = std::move(adopt);
		automatic_ = automatic;
		runSync();
	}

	void review(WorkbenchClient * client, QString const & kind, QString const & id,
		QString const & canonicalDigest)
	{
		client_ = client;
		canonicalDigest_ = canonicalDigest;
		loadReview(kind, id, false);
	}

private:
	void showProgress(QString const & message, int passed = -1)
	{
		checkpoint_ = qMax(checkpoint_, passed);
		if (progress_)
			progress_(message, checkpoint_);
	}

	void updateProgress(QJsonObject const & operation)
	{
		if (field(operation, "progressId") != progressId_)
			return;
		QPointer<SyncRun> const self(this);
		notifyAdoption(operation);
		if (!self || !poll_.isActive() || field(operation, "status") != QStringLiteral("running"))
			return;
		QString const stage = field(operation, "phase");
		QString const task = field(operation, "operation");
		int passed = 0;
		if (task == QStringLiteral("pull"))
			passed = 1; // The local snapshot has been frozen.
		else if (stage == QStringLiteral("candidate-create"))
			passed = 2; // The remote merge is available.
		else if (stage == QStringLiteral("candidate-adopted"))
			passed = 4; // The verified revision is ready in LyX.
		else if (task == QStringLiteral("refresh"))
			passed = 3; // The local conversion candidate is available.
		else if (task == QStringLiteral("lyx-to-overleaf-prepare")
			 || task == QStringLiteral("prepare-commit"))
			passed = 4; // Local processing is complete or unnecessary.
		else if (task == QStringLiteral("execute"))
			passed = 5; // The publication plan is ready.
		showProgress(field(operation, "message"), passed);
	}

	void fail(QString const & message)
	{
		finish(false, message, true);
	}

	void notifyAdoption(QJsonObject const & evidence)
	{
		QString const digest = field(evidence, "adoptedCanonicalDigest");
		if (adopt_ && !digest.isEmpty() && field(evidence, "progressId") == progressId_)
			adopt_(digest);
	}

	void finish(bool pulled, QString const & message, bool failed = false, bool needsManual = false)
	{
		poll_.stop();
		auto completion = std::move(completion_);
		deleteLater();
		if (completion)
			completion({pulled, message, failed, needsManual});
	}

	void runSync(QString const & resumeConflict = {}, QJsonObject body = {})
	{
		showProgress(body.contains(QStringLiteral("candidateId"))
			? qt_("Applying the reviewed decisions…") : qt_("Checking for changes in LyX and Overleaf…"), 0);
		progressId_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
		polling_ = false;
		poll_.start(1200);
		body.insert(QStringLiteral("confirmed"), true);
		body.insert(QStringLiteral("progressId"), progressId_);
		if (!expectedDiskSha256_.isEmpty())
			body.insert(QStringLiteral("expectedDiskSha256"), expectedDiskSha256_);
		if (automatic_)
			body.insert(QStringLiteral("automatic"), true);
		if (!resumeConflict.isEmpty())
			body.insert(QStringLiteral("resumeConflictId"), resumeConflict);
		QPointer<SyncRun> self(this);
		client_->post(route_ + QStringLiteral("/sync/bidirectional"), body, [self](WorkbenchReply const & reply) {
			if (!self)
				return;
			self->poll_.stop();
			if (!reply.ok()) {
				if (!self->automatic_ && field(objectField(reply.data, "error"), "code")
				    == QStringLiteral("SYNC_CHINESE_REMAINING")) {
					QMessageBox::warning(self->owner_, qt_("Sync with Overleaf"), QStringLiteral("还剩中文字符"));
					if (!self)
						return;
				}
				QJsonObject const details = objectField(objectField(reply.data, "error"), "details");
				QString const id = field(details, "conflictId");
				if (!id.isEmpty()) {
					if (self->automatic_) {
						self->finish(false, qt_("Overleaf changes need review. Click Sync with Overleaf to review them."), false, true);
						return;
					}
					self->reviewDirection_ = field(details, "direction");
					QString kind = field(details, "conflictKind");
					if (kind.isEmpty())
						kind = QStringLiteral("authority");
					self->loadReview(kind, id, true);
				} else {
					self->fail(reply.error);
				}
				return;
			}
			QString const status = field(reply.data, "status");
			QString const direction = field(reply.data, "direction");
			self->reviewDirection_ = direction;
			self->notifyAdoption(reply.data);
			if (!self)
				return;
			if (status == QStringLiteral("review-required")) {
				if (self->automatic_) {
					self->finish(false, qt_("Overleaf changes need review. Click Sync with Overleaf to review them."), false, true);
					return;
				}
				QJsonObject const candidate = objectField(objectField(reply.data, "candidateResult"), "candidate");
				QString const id = field(candidate, "candidateId");
				if (!id.isEmpty()) {
					self->loadReview(QStringLiteral("tex"), id, true);
					return;
				}
			}
			if (status == QStringLiteral("manual-required") && self->automatic_)
				self->finish(false, qt_("There are local changes to publish. Click Sync with Overleaf to continue."), false, true);
			else
				self->finishSync(status, direction, reply.data);
		});
	}

	void finishSync(QString const & status, QString const & direction, QJsonObject const & data)
	{
		bool const updated = data.value(QStringLiteral("localUpdated")).toBool();
		if (status == QStringLiteral("partial-success") && updated) {
			QString message = qt_("The LyX project was updated. Publishing to Overleaf could not be completed.");
			QString const error = field(objectField(data, "error"), "message");
			if (!error.isEmpty())
				message += QLatin1Char('\n') + error;
			finish(true, message, true);
		} else if (status == QStringLiteral("published") && direction == QStringLiteral("bidirectional")) {
			finishSuccessfulSync(updated, qt_("Updated the LyX project, published to Overleaf, and verified the Git revision."));
		} else if (status == QStringLiteral("published") && direction == QStringLiteral("lyx-to-overleaf")) {
			finishSuccessfulSync(updated, qt_("Published to Overleaf and verified the Git revision."));
		} else if (status == QStringLiteral("updated") && updated) {
			finishSuccessfulSync(true, qt_("Applied the Overleaf changes to the LyX project."));
		} else if (status == QStringLiteral("latest")) {
			finishSuccessfulSync(updated, qt_("LyX and Overleaf are up to date."));
		} else {
			QString const reason = field(data, "reason");
			finish(updated, reason.isEmpty() ? qt_("Sync could not be completed.") : reason, true);
		}
	}

	void finishSuccessfulSync(bool updated, QString const & message)
	{
		showProgress(message, GuiProjectDashboard::syncCheckpoints);
		finish(updated, message);
	}

	QString reviewDirection() const
	{
		if (reviewDirection_ == QStringLiteral("lyx-to-overleaf"))
			return QStringLiteral("push");
		if (reviewDirection_ == QStringLiteral("overleaf-to-lyx"))
			return QStringLiteral("pull");
		return reviewDirection_;
	}

	void loadReview(QString const & kind, QString const & id, bool continueSync)
	{
		if (id.isEmpty() || (kind != QStringLiteral("authority") && kind != QStringLiteral("local")
			&& kind != QStringLiteral("tex"))) {
			fail(qt_("The Workbench did not provide a usable review."));
			return;
		}
		showProgress(qt_("Loading the frozen conflict evidence…"));
		QString const escaped = QString::fromLatin1(QUrl::toPercentEncoding(id));
		QString base;
		QString detail;
		QString media;
		if (kind == QStringLiteral("authority")) {
			base = route_ + QStringLiteral("/sync/conflicts/") + escaped;
			media = base + QStringLiteral("/preview");
		} else if (kind == QStringLiteral("local")) {
			base = route_ + QStringLiteral("/conflicts/") + escaped;
			detail = QStringLiteral("/workshop");
			media = base + QStringLiteral("/preview");
		} else {
			base = route_ + QStringLiteral("/transfer/local-to-lyx/candidates/") + escaped;
			detail = QStringLiteral("/workshop");
			media = base + QStringLiteral("/resource-preview");
		}
		QPointer<SyncRun> self(this);
		client_->get(base + detail, [self, kind, id, continueSync, base, media](WorkbenchReply const & reply) {
			if (!self)
				return;
			if (!reply.ok()) {
				self->fail(reply.error);
				return;
			}
			QJsonObject metadata{
				{QStringLiteral("kind"), kind},
				{QStringLiteral("projectName"), self->name_},
				{QStringLiteral("direction"), continueSync ? self->reviewDirection() : QString()},
				{QStringLiteral("canonicalDigest"), self->canonicalDigest_},
				{QStringLiteral("resourceEvidence"), self->resourceEvidence_}
			};
			auto * review = new SuperLyxConflictDialog(reply.data, metadata, self->owner_,
				[self, media](QString const & path, QString const & side,
					std::function<void(QByteArray const &, QString const &)> done) {
					if (!self)
						return;
					QUrlQuery query;
					query.addQueryItem(QStringLiteral("path"), QString::fromLatin1(QUrl::toPercentEncoding(path)));
					query.addQueryItem(QStringLiteral("side"), side);
					self->client_->get(media, [self, done](WorkbenchReply const & asset) {
						if (self)
							done(asset.bytes, asset.error);
					}, query);
				});
			review->setAttribute(Qt::WA_DeleteOnClose);
			review->setObjectName(QStringLiteral("overleafSyncReview"));
			QObject::connect(review, &QDialog::finished, self,
				[self, review, kind, id, base, continueSync](int result) {
					if (result == QDialog::Accepted)
						self->submitReview(kind, id, base, continueSync, review->submission());
					else
						self->finish(false, qt_("The review is still pending."));
				});
			self->showProgress(qt_("Review required"));
			review->show();
		});
	}

	void submitReview(QString const & kind, QString const & id, QString const & base,
		bool continueSync, QJsonObject const & submission)
	{
		showProgress(qt_("Applying the reviewed decisions…"));
		if (kind == QStringLiteral("authority")) {
			submitAuthority(id, base, continueSync, submission.value(QStringLiteral("pathResolutions")).toArray(), 0);
			return;
		}
		QString const action = field(submission, "action");
		QJsonObject body;
		QString endpoint;
		if (kind == QStringLiteral("local")) {
			endpoint = base + QStringLiteral("/resolve");
			body = submission;
		} else if (action == QStringLiteral("review") || action == QStringLiteral("adopt")
			|| action == QStringLiteral("complete-sync")) {
			body = objectField(submission, "body");
			resourceEvidence_ = objectField(submission, "resourceEvidence");
			if (continueSync && action == QStringLiteral("complete-sync")) {
				body.insert(QStringLiteral("candidateId"), id);
				runSync({}, body);
				return;
			}
			endpoint = base + QLatin1Char('/') + action;
		} else {
			fail(qt_("The review did not provide a valid action."));
			return;
		}
		QPointer<SyncRun> self(this);
		client_->post(endpoint, body, [self, kind, action, continueSync](WorkbenchReply const & reply) {
			if (!self)
				return;
			if (!reply.ok()) {
				self->fail(reply.error);
				return;
			}
			if (action == QStringLiteral("review") || field(reply.data, "status") == QStringLiteral("review-required")) {
				self->loadReview(kind, field(objectField(reply.data, "candidate"), "candidateId"), continueSync);
			} else if (kind == QStringLiteral("local") && continueSync) {
				self->runSync();
			} else {
				self->finish(action == QStringLiteral("complete-sync") || action == QStringLiteral("adopt"),
					qt_("Applied the reviewed changes."));
			}
		});
	}

	void submitAuthority(QString const & id, QString const & base, bool continueSync,
		QJsonArray const & choices, int index)
	{
		bool const apply = index == choices.size();
		QString const suffix = apply ? QStringLiteral("/apply") : QStringLiteral("/resolve-path");
		QJsonObject const body = apply ? QJsonObject() : choices.at(index).toObject();
		QPointer<SyncRun> self(this);
		client_->post(base + suffix, body, [self, id, base, choices, index, apply, continueSync](WorkbenchReply const & reply) {
			if (!self)
				return;
			if (!reply.ok()) {
				QString const code = field(objectField(reply.data, "error"), "code");
				if (code == QStringLiteral("CONFLICT_LOCAL_CHANGED")
				    || code == QStringLiteral("CONFLICT_REMOTE_CHANGED")
				    || code == QStringLiteral("CONFLICT_VERSION_CHANGED")) {
					self->client_->post(base + QStringLiteral("/supersede"),
						{{QStringLiteral("reason"), code}}, [self, reply](WorkbenchReply const & archived) {
							if (self)
								self->fail(archived.ok() ? reply.error + QLatin1Char('\n')
									+ qt_("The earlier choices are archived. Start sync again to review the updated files.")
									: archived.error);
						});
				} else {
					self->fail(reply.error);
				}
				return;
			}
			if (!apply)
				self->submitAuthority(id, base, continueSync, choices, index + 1);
			else if (continueSync)
				self->runSync(id);
			else
				self->finish(false, qt_("Applied the reviewed choices."));
		});
	}

	QWidget * const owner_;
	QString const route_;
	QString const name_;
	GuiProjectDashboard::SyncProgress progress_;
	int checkpoint_ = -1;
	WorkbenchClient * client_ = nullptr;
	QTimer poll_;
	bool polling_ = false;
	QString progressId_;
	QString expectedDiskSha256_;
	GuiProjectDashboard::SyncAdoption adopt_;
	bool automatic_ = false;
	QString canonicalDigest_;
	QString reviewDirection_;
	QJsonObject resourceEvidence_;
	GuiProjectDashboard::SyncCompletion completion_;
};


#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
class DashboardPdfPage final : public QWidget {
public:
	DashboardPdfPage(QPdfDocument * document, QWidget * parent)
		: QWidget(parent), document_(document)
	{}

	void setPage(int page)
	{
		page_ = page;
		QSize size = document_->pagePointSize(page).toSize();
		size.scale(QSize(1100, 1500), Qt::KeepAspectRatio);
		resize(size);
		raster_ = QImage();
		update();
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.fillRect(rect(), Qt::white);
		if (page_ < 0)
			return;
		QSize const pixels = boundedPdfRasterSize(QSizeF(size()) * painter.device()->devicePixelRatioF());
		if (pixels != pixels_ || raster_.isNull()) {
			raster_ = document_->render(page_, pixels);
			pixels_ = pixels;
		}
		painter.setRenderHint(QPainter::SmoothPixmapTransform);
		painter.drawImage(rect(), raster_);
	}

private:
	QPdfDocument * document_;
	int page_ = -1;
	QSize pixels_;
	QImage raster_;
};
#endif


bool showPdf(QWidget * parent, QString const & title, QByteArray const & data)
{
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
	auto * viewer = new QDialog(parent);
	viewer->setAttribute(Qt::WA_DeleteOnClose);
	viewer->setWindowTitle(title);
	auto * bytes = new QBuffer(viewer);
	bytes->setData(data);
	bytes->open(QIODevice::ReadOnly);
	auto * document = new QPdfDocument(viewer);
	document->load(bytes);
	if (document->pageCount() < 1) {
		delete viewer;
		return false;
	}
	auto * layout = new QVBoxLayout(viewer);
	auto * page = new QSpinBox(viewer);
	page->setRange(1, document->pageCount());
	page->setPrefix(qt_("Page") + QLatin1Char(' '));
	page->setSuffix(QStringLiteral(" / %1").arg(document->pageCount()));
	layout->addWidget(page, 0, Qt::AlignHCenter);
	auto * scroll = new QScrollArea(viewer);
	scroll->setAlignment(Qt::AlignHCenter);
	auto * image = new DashboardPdfPage(document, scroll);
	scroll->setWidget(image);
	layout->addWidget(scroll);
	QObject::connect(page, qOverload<int>(&QSpinBox::valueChanged), image,
		[image](int value) { image->setPage(value - 1); });
	image->setPage(0);
	viewer->resize(900, 750);
	viewer->show();
	return true;
#else
	Q_UNUSED(title);
	auto * file = new QTemporaryFile(QDir::tempPath() + QStringLiteral("/superlyx-revision-XXXXXX.pdf"), parent);
	if (file->open() && file->write(data) == data.size() && file->flush()) {
		file->close();
		if (QDesktopServices::openUrl(QUrl::fromLocalFile(file->fileName())))
			return true;
	}
	delete file;
	return false;
#endif
}

} // namespace


struct GuiProjectDashboard::Private {
	explicit Private(GuiProjectDashboard * owner)
		: window(owner), client(owner)
	{
		auto * layout = new QVBoxLayout(window);
		layout->setContentsMargins(22, 24, 22, 24);
		layout->setSpacing(0);
		auto * heading = new QLabel(qt_("Projects"), window);
		heading->setObjectName(QStringLiteral("dashboardHeading"));
		auto * header = new QHBoxLayout;
		header->setSpacing(12);
		header->addWidget(heading);
		header->addStretch();
		add = new QPushButton(qt_("Add Project"), window);
		add->setToolTip(qt_("Add Overleaf Project"));
		styleUtilityAction(add);
		header->addWidget(add);
		refresh = new QPushButton(qt_("Refresh"), window);
		styleUtilityAction(refresh);
		header->addWidget(refresh);
		layout->addLayout(header);

		auto * hint = new QLabel(qt_("Double-click a project to open its LyX editor."), window);
		hint->setObjectName(QStringLiteral("dashboardHint"));
		hint->setWordWrap(true);
		layout->addSpacing(6);
		layout->addWidget(hint);
		layout->addSpacing(22);

		projects = new DashboardProjectList(window);
		projects->setObjectName(QStringLiteral("dashboardProjects"));
		projects->setAccessibleName(qt_("Projects"));
		projects->setRootIsDecorated(false);
		projects->setAllColumnsShowFocus(true);
		projects->setSelectionBehavior(QAbstractItemView::SelectRows);
		projects->setSelectionMode(QAbstractItemView::SingleSelection);
		projects->setTextElideMode(Qt::ElideRight);
		projects->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
		projects->setContextMenuPolicy(Qt::CustomContextMenu);
		projects->setIconSize(QSize(21, 21));
		projects->setUniformRowHeights(true);
		projects->setHeaderLabels({qt_("Project"), qt_("Last synced"), qt_("Overleaf")});
		projects->header()->setSectionsMovable(false);
		projects->header()->setSectionResizeMode(0, QHeaderView::Stretch);
		projects->header()->setSectionResizeMode(1, QHeaderView::Fixed);
		projects->header()->setSectionResizeMode(2, QHeaderView::Fixed);
		projects->header()->setStretchLastSection(false);
		layout->addWidget(projects, 1);

		message = new QLabel(window);
		message->setObjectName(QStringLiteral("dashboardMessage"));
		message->setTextFormat(Qt::PlainText);
		message->setWordWrap(true);
		layout->addWidget(message);
		message->hide();

		QObject::connect(refresh, &QPushButton::clicked, window, [this] { reload(); });
		QObject::connect(projects, &QTreeWidget::itemActivated, window, [this](QTreeWidgetItem * item, int) {
			openProject(item->data(0, Qt::UserRole).toJsonObject());
		});
		QObject::connect(add, &QPushButton::clicked, window, [this] { importProject(); });
		QObject::connect(projects, &QTreeWidget::customContextMenuRequested, window, [this](QPoint const & point) {
			QTreeWidgetItem * item = projects->itemAt(point);
			if (item)
				projects->setCurrentItem(item);
			showProjectMenu(projects->viewport()->mapToGlobal(point), item);
		});
		auto * openFile = new QShortcut(QKeySequence::Open, window);
		QObject::connect(openFile, &QShortcut::activated, window, [this] { openLyxFile(); });
		auto * context = new QShortcut(QKeySequence(Qt::SHIFT | Qt::Key_F10), projects);
		context->setContext(Qt::WidgetWithChildrenShortcut);
		QObject::connect(context, &QShortcut::activated, window, [this] {
			QTreeWidgetItem * item = projects->currentItem();
			QPoint const point = item ? projects->visualItemRect(item).center() : QPoint(0, 0);
			showProjectMenu(projects->viewport()->mapToGlobal(point), item);
		});
		QObject::connect(&statusTimer, &QTimer::timeout, window, [this] {
			if (window->isVisible() && connected && !loading)
				fetchProjects(false);
		});
		statusTimer.start(8000);
		updateActions();
	}

#ifdef Q_OS_WIN
	bool closingEditors = false;

	bool canQuit() const
	{
		return !closingEditors && !importing && openingProjects.isEmpty()
			&& busyProjects.isEmpty() && !QApplication::activeModalWidget();
	}

	void requestQuit(bool restart)
	{
		if (!canQuit())
			return;
		closingEditors = true;
		window->setEnabled(false);
		auto * watcher = new QFutureWatcher<bool>(window);
		QObject::connect(watcher, &QFutureWatcher<bool>::finished, window, [this, watcher, restart] {
			bool const closed = watcher->result();
			watcher->deleteLater();
			window->setEnabled(true);
			closingEditors = false;
			if (closed && canQuit())
				lyx::dispatch(FuncRequest(LFUN_LYX_QUIT, restart ? "restart-dashboard" : ""));
		});
		watcher->setFuture(QtConcurrent::run([] { return EditorWindows().requestClose(); }));
	}

	void installTray()
	{
		// Only the dashboard instance owns the notification icon. Managed
		// editors and batch exports keep their normal lifetime.
		if (!QSystemTrayIcon::isSystemTrayAvailable())
			return;
		QIcon const icon = QIcon::fromTheme("lyx", getIcon("images/", "lyx", "svg,png"));
		if (icon.isNull())
			return;
		window->setWindowIcon(icon);
		auto * tray = new QSystemTrayIcon(icon, window);
		tray->setToolTip(QStringLiteral("SuperLyX — ") + qt_("Projects"));
		auto * menu = new QMenu(window);
		auto restore = [this] {
			if (QWidget * modal = QApplication::activeModalWidget()) {
				modal->raise();
				modal->activateWindow();
				return;
			}
			window->showDashboard();
		};
		menu->setDefaultAction(menu->addAction(qt_("Show Project List"), window, restore));
		menu->addSeparator();
		auto * restart = menu->addAction(qt_("Restart SuperLyX"), window, [this] { requestQuit(true); });
		auto * quit = menu->addAction(qt_("Exit SuperLyX"), window, [this] { requestQuit(false); });
		QObject::connect(menu, &QMenu::aboutToShow, window, [this, restart, quit] {
			restart->setEnabled(canQuit());
			quit->setEnabled(canQuit());
		});
		tray->setContextMenu(menu);
		QObject::connect(tray, &QSystemTrayIcon::activated, window,
			[restore](QSystemTrayIcon::ActivationReason reason) {
				if (reason == QSystemTrayIcon::Trigger || reason == QSystemTrayIcon::DoubleClick)
					restore();
			});
		tray->show();
		// Closing this QWidget hides it. The explicit quit action still goes
		// through LyX's normal save prompts for any locally opened documents.
		QApplication::setQuitOnLastWindowClosed(false);
	}
#endif

	void setNotice(QString const & text)
	{
		message->setText(text);
		message->setVisible(!text.isEmpty());
	}

	static void styleUtilityAction(QPushButton * button)
	{
		button->setProperty("dashboardAction", QStringLiteral("utility"));
		button->setIconSize(QSize(17, 17));
	}

	void applyAppearance()
	{
		QPalette const palette = QApplication::palette();
		if (hasAppearance && palette == appliedPalette)
			return;
		appliedPalette = palette;
		hasAppearance = true;
		QColor const foreground = palette.color(QPalette::WindowText);
		QColor const disabled = palette.color(QPalette::Disabled, QPalette::ButtonText);
		bool const dark = palette.color(QPalette::Window).lightness() < 128;
		QColor const canvas(dark ? "#1b1d22" : "#f3f5fb");
		QColor const header(dark ? "#272b31" : "#e8ecf5");
		QColor const border(dark ? "#515964" : "#aeb9cf");
		QColor const divider(dark ? "#3c424b" : "#cbd3e3");
		QColor const selected(dark ? "#294562" : "#dce5fa");
		QColor const accent(dark ? "#99c6fc" : "#2546be");
		QColor const hover(dark ? "#273549" : "#e9efff");
		QColor const buttonBase(dark ? "#22252b" : "#f8faff");
		QColor const muted(dark ? "#babfc8" : "#525d70");
		double const body = qMax(11., QApplication::font().pointSizeF() * 1.10);
		QString style = QString::fromLatin1(R"QSS(
QWidget#superLyXProjectDashboard { background: @CANVAS@; }
QLabel#dashboardHeading {
  color: @TEXT@; font-size: @TITLE@pt; font-weight: 700;
}
QLabel#dashboardHint, QLabel#dashboardMessage { color: @MUTED@; font-size: @BODY@pt; }
QLabel#dashboardMessage { padding-top: 8px; }
QTreeWidget#dashboardProjects {
  background: @CANVAS@; color: @TEXT@; font-size: @BODY@pt; border: 1px solid @BORDER@; border-radius: 5px;
  selection-background-color: @SELECTED@; selection-color: @TEXT@; outline: 0px;
}
QTreeWidget#dashboardProjects::item {
  border-bottom: 1px solid @DIVIDER@; padding-left: 14px; padding-right: 8px;
}
QTreeWidget#dashboardProjects::item:selected { background: @SELECTED@; color: @TEXT@; }
QTreeWidget#dashboardProjects QHeaderView { background: @HEADER@; border: none; }
QTreeWidget#dashboardProjects QHeaderView::section {
  padding: 10px 14px; color: @TEXT@; background: @HEADER@;
  border: none; border-bottom: 1px solid @BORDER@; font-size: @BODY@pt; font-weight: 600;
}
QPushButton[dashboardAction], QToolButton[dashboardAction] {
  color: @ACCENT@; background: @BUTTON@; border: 1px solid @ACCENT@; border-radius: 5px;
  font-size: @BODY@pt; padding: 6px 10px; min-height: 18px;
}
QPushButton[dashboardAction="utility"] { padding: 8px 13px; }
QPushButton[dashboardAction]:hover, QPushButton[dashboardAction]:pressed,
QToolButton[dashboardAction]:hover, QToolButton[dashboardAction]:pressed { background: @HOVER@; }
QPushButton[dashboardAction]:focus, QToolButton[dashboardAction]:focus { border: 2px solid @ACCENT@; padding: 5px 9px; }
QPushButton[dashboardAction="utility"]:focus { padding: 7px 12px; }
QPushButton[dashboardAction]:disabled, QToolButton[dashboardAction]:disabled {
  color: @MUTED@; border-color: @BORDER@; background: @CANVAS@;
}
)QSS");
		QList<QPair<QString, QColor>> const colors{
			{QStringLiteral("@CANVAS@"), canvas}, {QStringLiteral("@TEXT@"), foreground},
			{QStringLiteral("@MUTED@"), muted}, {QStringLiteral("@BORDER@"), border},
			{QStringLiteral("@SELECTED@"), selected}, {QStringLiteral("@DIVIDER@"), divider},
			{QStringLiteral("@HEADER@"), header}, {QStringLiteral("@ACCENT@"), accent},
			{QStringLiteral("@BUTTON@"), buttonBase}, {QStringLiteral("@HOVER@"), hover}
		};
		for (auto const & token : colors)
			style.replace(token.first, token.second.name());
		style.replace(QStringLiteral("@BODY@"), QString::number(body, 'f', 1));
		style.replace(QStringLiteral("@TITLE@"), QString::number(qMax(23., body * 2.28), 'f', 1));
		window->setStyleSheet(style);
		projects->setSelectionBorder(accent);
		projectIcon = dashboardIcon(DashboardGlyph::Document, foreground, disabled);
		syncIcon = dashboardIcon(DashboardGlyph::Refresh, accent, muted);
		add->setIcon(dashboardIcon(DashboardGlyph::Add, accent, muted));
		refresh->setIcon(syncIcon);
		add->ensurePolished();
		QFontMetrics const fm(add->font());
		actionButtonWidth = fm.horizontalAdvance(qt_("Sync with Overleaf")) + 64;
		int const actionsWidth = actionButtonWidth + 38;
		int const stateWidth = qMax(154, fm.horizontalAdvance(qt_("Import review required")) + 38);
		rowHeight = qMax(56, fm.height() + 38);
		projects->header()->resizeSection(1, stateWidth);
		projects->header()->resizeSection(2, actionsWidth);
		window->setMinimumWidth(actionsWidth + stateWidth + 170);
		renderProjects();
	}

	void reload()
	{
		if (loading || importing || !busyProjects.isEmpty())
			return;
		loading = true;
		updateActions();
		setNotice(qt_("Connecting to the local Workbench…"));
		client.open([this](WorkbenchReply const & reply) {
			if (reply.ok()) {
				connected = true;
				fetchProjects(true);
			} else {
				loading = false;
				connected = false;
				setNotice(reply.error);
				updateActions();
			}
		});
	}

	void fetchProjects(bool announce, bool reconnect = false)
	{
		loading = true;
		client.get(QStringLiteral("/api/projects"), [this, announce, reconnect](WorkbenchReply const & reply) {
			loading = false;
			if (!reply.ok()) {
				connected = false;
				setNotice(reply.error);
				updateActions();
				if (reconnect && window->isVisible())
					reload();
				return;
			}
			QJsonArray const registered = reply.data.value(QStringLiteral("projects")).toArray();
			if (registered != listed || announce) {
				listed = registered;
				renderProjects();
			}
			if (announce)
				setNotice(registered.isEmpty() ? qt_("There are no registered projects.") : QString());
			updateActions();
		});
	}

	QJsonObject selected() const
	{
		return projects->currentItem() ? projects->currentItem()->data(0, Qt::UserRole).toJsonObject() : QJsonObject();
	}

	void updateActions()
	{
		refresh->setEnabled(!loading && !importing && busyProjects.isEmpty());
		add->setEnabled(connected && !importing);
		for (int idx = 0; idx != projects->topLevelItemCount(); ++idx) {
			QTreeWidgetItem * item = projects->topLevelItem(idx);
			QJsonObject const entry = item->data(0, Qt::UserRole).toJsonObject();
			QString const projectId = field(entry, "projectId");
			QWidget * buttons = projects->itemWidget(item, 2);
			bool const allowed = connected && syncAvailable(entry) && !busyProjects.contains(projectId)
				&& !openingProjects.contains(projectId);
			if (buttons)
				buttons->setEnabled(allowed);
		}
	}

	void openLyxFile()
	{
		QString const path = QFileDialog::getOpenFileName(window, qt_("Open LyX File"),
			QString(), qt_("LyX documents (*.lyx)"));
		if (!path.isEmpty())
			lyx::dispatch(FuncRequest(LFUN_FILE_OPEN, path.toUtf8().constData()));
	}

	void showProjectMenu(QPoint const & at, QTreeWidgetItem * item)
	{
		QJsonObject const project = item ? item->data(0, Qt::UserRole).toJsonObject() : QJsonObject();
		QString const id = field(project, "projectId");
		QMenu menu(window);
		if (!id.isEmpty()) {
			bool const available = connected && !busyProjects.contains(id) && !openingProjects.contains(id);
			auto * open = menu.addAction(qt_("Open Project"), [this, project] { openProject(project); });
			open->setEnabled(available);
			auto * history = menu.addAction(qt_("History and PDF…"), [this, project] { showHistory(project); });
			history->setEnabled(connected);
			auto * credentials = menu.addAction(qt_("Git Credentials…"), [this, project] { configureGit(project); });
			credentials->setEnabled(available && !field(project, "overleafProjectId").isEmpty());
			if (project.value(QStringLiteral("initialLyxReviewRequired")).toBool()) {
				auto * review = menu.addAction(qt_("Review Import…"), [this, project] { reviewImport(project); });
				review->setEnabled(available);
			}
			QString const blockedConversion = field(project, "blockedSyncConversionId");
			if (!blockedConversion.isEmpty()) {
				auto * review = menu.addAction(qt_("Review LyX conversion"), [this, project, blockedConversion] {
					makeRun(project)->review(&client, QStringLiteral("tex"), blockedConversion,
						field(project, "canonicalDigest"));
				});
				review->setEnabled(available);
			}
			menu.addSeparator();
		}
		menu.addAction(qt_("Open LyX File…"), [this] { openLyxFile(); });
		menu.exec(at);
	}

	bool syncAvailable(QJsonObject const & project) const
	{
		QJsonObject const authority = objectField(project, "syncAuthority");
		QString const lease = field(objectField(project, "lease"), "state");
		return authority.value(QStringLiteral("available")).toBool()
			&& authority.value(QStringLiteral("bound")).toBool()
			&& (lease.isEmpty() || lease == QStringLiteral("idle"))
			&& !project.value(QStringLiteral("initialLyxReviewRequired")).toBool();
	}

	QString projectStatus(QJsonObject const & entry) const
	{
		QString const id = field(entry, "projectId");
		if (openingProjects.contains(id))
			return qt_("Opening…");
		if (busyProjects.contains(id))
			return qt_("Working…");
		if (entry.value(QStringLiteral("initialLyxReviewRequired")).toBool())
			return qt_("Import review required");
		QJsonObject const operation = objectField(entry, "syncOperation");
		if (field(operation, "status") == QStringLiteral("running"))
			return qt_("Syncing…");
		QString const lease = field(objectField(entry, "lease"), "state");
		if (lease == QStringLiteral("human-active"))
			return qt_("Editor open");
		if (!lease.isEmpty() && lease != QStringLiteral("idle"))
			return qt_("Busy");
		if (entry.value(QStringLiteral("conflicts")).toInt() > 0)
			return qt_("Review required");
		if (!field(entry, "blockedSyncConversionId").isEmpty())
			return qt_("Conversion blocked");
		if (field(entry, "overleafProjectId").isEmpty())
			return qt_("Local project");
		QJsonObject const authority = objectField(entry, "syncAuthority");
		if (!authority.value(QStringLiteral("bound")).toBool()
		    || !authority.value(QStringLiteral("available")).toBool())
			return qt_("Git setup required");
		return {};
	}

	void renderProjects()
	{
		QString const previous = field(selected(), "projectId");
		int const scroll = projects->verticalScrollBar()->value();
		QSignalBlocker const selectionChanges(projects);
		projects->setUpdatesEnabled(false);
		projects->clear();
		for (QJsonValue const value : listed) {
			QJsonObject const entry = value.toObject();
			QString const id = field(entry, "projectId");
			if (id.isEmpty())
				continue;
			QString name = field(entry, "name");
			if (name.isEmpty())
				name = id;
			QDateTime const synced = lastSync(entry);
			QString const status = projectStatus(entry);
			auto * item = new QTreeWidgetItem(projects, QStringList{name, status.isEmpty() ? syncTimeLabel(synced) : status});
			item->setIcon(0, projectIcon);
			item->setData(0, Qt::UserRole, entry);
			item->setToolTip(0, field(entry, "canonicalLyxPath"));
			if (synced.isValid())
				item->setToolTip(1, QLocale().toString(synced, QLocale::LongFormat));
			auto * buttons = new QWidget(projects);
			auto * row = new QHBoxLayout(buttons);
			row->setContentsMargins(0, 7, 4, 7);
			row->setSpacing(12);
			auto * sync = new QToolButton(buttons);
			GuiProjectDashboard::configureSyncButton(sync,
				[this, entry] { syncProject(entry); });
			sync->setObjectName(QStringLiteral("dashboardOverleafSync"));
			sync->setProperty("dashboardAction", QStringLiteral("sync"));
			sync->setIconSize(QSize(17, 17));
			sync->setIcon(syncIcon);
			sync->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
			sync->setFixedWidth(actionButtonWidth);
			sync->setAccessibleName(sync->text() + QStringLiteral(" — ") + name);
			row->addWidget(sync);
			row->addStretch(1);
			projects->setItemWidget(item, 2, buttons);
			item->setSizeHint(0, QSize(0, rowHeight));
			if (!syncAvailable(entry)) {
				QString const hint = field(objectField(entry, "lease"), "purpose") == QStringLiteral("native-lyx-edit")
					? qt_("Use the Overleaf sync button in the open editor's PDF toolbar.")
					: status;
				buttons->setToolTip(hint);
				sync->setToolTip(hint);
			}
			if (previous == id)
				projects->setCurrentItem(item);
		}
		if (!projects->currentItem() && projects->topLevelItemCount())
			projects->setCurrentItem(projects->topLevelItem(0));
		projects->verticalScrollBar()->setValue(scroll);
		projects->setUpdatesEnabled(true);
		updateActions();
	}

	void showResult(WorkbenchReply const & reply, QString const & success)
	{
		setNotice(reply.ok() ? success : reply.error);
	}

	void openProject(QJsonObject const & project)
	{
		QString const id = field(project, "projectId");
		if (!connected || id.isEmpty() || openingProjects.contains(id) || busyProjects.contains(id))
			return;
		if (project.value(QStringLiteral("initialLyxReviewRequired")).toBool()) {
			reviewImport(project);
			return;
		}
		openingProjects.insert(id);
		renderProjects();
		client.post(projectRoute(id) + QStringLiteral("/authoring/open"), {}, [this, id](WorkbenchReply const & reply) {
			openingProjects.remove(id);
			bool const opened = reply.ok() && reply.data.value(QStringLiteral("opened")).toBool();
			if (opened && openingProjects.isEmpty() && busyProjects.isEmpty() && !importing) {
				setNotice(QString());
				renderProjects();
				window->close();
				return;
			}
			setNotice(opened ? qt_("Opened the project in LyX.")
				: (reply.ok() ? qt_("Could not open file") : reply.error));
			renderProjects();
			if (!loading)
				fetchProjects(false);
		});
	}

	SyncRun * makeRun(QJsonObject const & project)
	{
		QString const id = field(project, "projectId");
		busyProjects.insert(id);
		renderProjects();
		QString const name = field(project, "name");
		return new SyncRun(window, id, name,
			[this, name](QString const & stage, int checkpoint) {
				setNotice(checkpoint < 0 ? qt_("%1 — %2").arg(name, stage)
					: qt_("%1 — %2 (%3/%4)").arg(name, stage)
						.arg(checkpoint).arg(GuiProjectDashboard::syncCheckpoints));
			},
			[this, id](GuiProjectDashboard::SyncResult const & result) {
				busyProjects.remove(id);
				setNotice(result.message);
				renderProjects();
				if (!loading)
					fetchProjects(false);
			});
	}

	void syncProject(QJsonObject const & project)
	{
		QString const id = field(project, "projectId");
		if (!connected || id.isEmpty() || !syncAvailable(project) || busyProjects.contains(id)
			|| openingProjects.contains(id))
			return;
		makeRun(project)->start(&client);
	}

	void reviewImport(QJsonObject const & project)
	{
		QString const id = field(project, "projectId");
		QString const candidateId = field(objectField(project, "reconciliationCandidate"), "candidateId");
		if (!connected || id.isEmpty() || busyProjects.contains(id))
			return;
		if (candidateId.isEmpty()) {
			setNotice(qt_("The import needs review, but no candidate is available."));
			return;
		}
		makeRun(project)->review(&client, QStringLiteral("tex"), candidateId, field(project, "canonicalDigest"));
	}

	GuiProjectDashboard * window;
	WorkbenchClient client;
	DashboardProjectList * projects = nullptr;
	QPushButton * add = nullptr;
	QPushButton * refresh = nullptr;
	QLabel * message = nullptr;
	QTimer statusTimer;
	QJsonArray listed;
	QSet<QString> busyProjects;
	QSet<QString> openingProjects;
	QIcon projectIcon;
	QIcon syncIcon;
	QPalette appliedPalette;
	int rowHeight = 56;
	int actionButtonWidth = 140;
	bool hasAppearance = false;
	bool connected = false;
	bool loading = false;
	bool importing = false;
private:
	void importProject();
	void configureGit(QJsonObject const & project);
	void showHistory(QJsonObject const & project);
};


void GuiProjectDashboard::Private::importProject()
{
	if (importing)
		return;
	QDialog dialog(window);
	dialog.setWindowTitle(qt_("Add Overleaf Project"));
	auto * layout = new QFormLayout(&dialog);
	auto * url = new QLineEdit(&dialog);
	auto * name = new QLineEdit(&dialog);
	auto * root = new QLineEdit(QStringLiteral("main.tex"), &dialog);
	auto * token = new QLineEdit(&dialog);
	token->setEchoMode(QLineEdit::Password);
	layout->addRow(qt_("Overleaf project URL"), url);
	layout->addRow(qt_("Project name (optional)"), name);
	layout->addRow(qt_("Main TeX file"), root);
	layout->addRow(qt_("Overleaf Git token"), token);
	auto * actions = new QDialogButtonBox(QDialogButtonBox::Ok | QDialogButtonBox::Cancel, &dialog);
	auto * submit = actions->button(QDialogButtonBox::Ok);
	submit->setText(qt_("Import"));
	submit->setEnabled(false);
	QObject::connect(url, &QLineEdit::textChanged, &dialog, [submit](QString const & text) {
		submit->setEnabled(!text.trimmed().isEmpty());
	});
	QObject::connect(actions, &QDialogButtonBox::accepted, &dialog, &QDialog::accept);
	QObject::connect(actions, &QDialogButtonBox::rejected, &dialog, &QDialog::reject);
	layout->addRow(actions);
	dialog.setMinimumWidth(490);
	if (dialog.exec() != QDialog::Accepted)
		return;
	QJsonObject body{
		{QStringLiteral("overleafUrl"), url->text().trimmed()},
		{QStringLiteral("name"), name->text().trimmed()},
		{QStringLiteral("rootTexFile"), root->text().trimmed()}
	};
	if (!token->text().isEmpty())
		body.insert(QStringLiteral("gitToken"), token->text());
	importing = true;
	updateActions();
	setNotice(qt_("Importing the Overleaf project…"));
	client.post(QStringLiteral("/api/projects"), body, [this](WorkbenchReply const & reply) {
		importing = false;
		showResult(reply, qt_("The Overleaf project is registered."));
		updateActions();
		if (!loading)
			fetchProjects(false);
	});
}


void GuiProjectDashboard::Private::configureGit(QJsonObject const & project)
{
	QString const id = field(project, "projectId");
	if (!connected || id.isEmpty() || busyProjects.contains(id))
		return;
	QString const path = projectRoute(id) + QStringLiteral("/sync/transport");
	busyProjects.insert(id);
	updateActions();
	client.get(path, [this, id, path](WorkbenchReply const & reply) {
		if (!reply.ok()) {
			busyProjects.remove(id);
			showResult(reply, QString());
			updateActions();
			return;
		}
		QDialog dialog(window);
		dialog.setWindowTitle(qt_("Overleaf Git Credentials"));
		auto * layout = new QFormLayout(&dialog);
		auto * state = new QLabel(reply.data.value(QStringLiteral("tokenConfigured")).toBool()
			? qt_("A Git token is stored for this project.") : qt_("No Git token is stored for this project."), &dialog);
		layout->addRow(state);
		auto * token = new QLineEdit(&dialog);
		token->setEchoMode(QLineEdit::Password);
		layout->addRow(qt_("Overleaf Git token"), token);
		auto * actions = new QDialogButtonBox(QDialogButtonBox::Save | QDialogButtonBox::Cancel, &dialog);
		auto * save = actions->button(QDialogButtonBox::Save);
		save->setEnabled(false);
		auto * test = actions->addButton(qt_("Test Stored Token"), QDialogButtonBox::ActionRole);
		QObject::connect(test, &QPushButton::clicked, &dialog, [&dialog] { dialog.done(2); });
		QObject::connect(token, &QLineEdit::textChanged, &dialog, [save](QString const & text) {
			save->setEnabled(!text.trimmed().isEmpty());
		});
		QObject::connect(actions, &QDialogButtonBox::accepted, &dialog, &QDialog::accept);
		QObject::connect(actions, &QDialogButtonBox::rejected, &dialog, &QDialog::reject);
		layout->addRow(actions);
		dialog.setMinimumWidth(460);
		int const decision = dialog.exec();
		if (decision == QDialog::Rejected) {
			busyProjects.remove(id);
			updateActions();
			return;
		}
		auto updated = [this, id, decision](WorkbenchReply const & result) {
			busyProjects.remove(id);
			showResult(result, decision == 2 ? qt_("The Overleaf Git connection works.")
				: qt_("Saved the Overleaf Git token."));
			updateActions();
			if (!loading)
				fetchProjects(false);
		};
		if (decision == 2)
			client.post(path + QStringLiteral("/test"), {}, std::move(updated));
		else
			client.put(path, {{QStringLiteral("mode"), QStringLiteral("git")},
				{QStringLiteral("token"), token->text().trimmed()}}, std::move(updated));
	});
}


void GuiProjectDashboard::Private::showHistory(QJsonObject const & project)
{
	QString const id = field(project, "projectId");
	if (!connected || id.isEmpty())
		return;
	QString const route = projectRoute(id);
	QString const name = field(project, "name");
	client.get(route + QStringLiteral("/revisions"), [this, project, route, name](WorkbenchReply const & reply) {
		if (!reply.ok()) {
			showResult(reply, QString());
			return;
		}
		auto * dialog = new QDialog(window);
		dialog->setAttribute(Qt::WA_DeleteOnClose);
		dialog->setWindowTitle(qt_("Revision History — %1").arg(name));
		auto * layout = new QVBoxLayout(dialog);
		auto * list = new QTreeWidget(dialog);
		list->setRootIsDecorated(false);
		list->setSelectionMode(QAbstractItemView::ExtendedSelection);
		list->setHeaderLabels({qt_("Saved"), qt_("Source"), qt_("Revision")});
		list->header()->setSectionResizeMode(QHeaderView::ResizeToContents);
		QJsonArray const revisions = reply.data.value(QStringLiteral("revisions")).toArray();
		for (QJsonValue const value : revisions) {
			QJsonObject const rev = value.toObject();
			QString const layer = field(rev, "layer");
			QString label = layer;
			if (layer == QStringLiteral("authoring"))
				label = qt_("LyX");
			else if (layer == QStringLiteral("remote"))
				label = qt_("Overleaf");
			else if (layer == QStringLiteral("publish"))
				label = qt_("Published TeX");
			auto * item = new QTreeWidgetItem(list, QStringList{localTime(field(rev, "createdAt")),
				label, field(rev, "revisionId")});
			item->setData(0, Qt::UserRole, rev);
		}
		layout->addWidget(list);
		auto * notice = new QLabel(dialog);
		notice->setTextFormat(Qt::PlainText);
		notice->setWordWrap(true);
		notice->setText(revisions.isEmpty() ? qt_("No revisions have been saved.")
			: qt_("Select two LyX revisions to compare their saved content."));
		layout->addWidget(notice);
		auto * actions = new QDialogButtonBox(QDialogButtonBox::Close, dialog);
		auto * pdf = actions->addButton(qt_("Open PDF"), QDialogButtonBox::ActionRole);
		auto * compare = actions->addButton(qt_("Compare"), QDialogButtonBox::ActionRole);
		auto * restore = actions->addButton(qt_("Restore LyX Revision…"), QDialogButtonBox::ActionRole);
		layout->addWidget(actions);
		auto selectedRevisions = [list] {
			QList<QJsonObject> result;
			for (QTreeWidgetItem const * item : list->selectedItems())
				result.append(item->data(0, Qt::UserRole).toJsonObject());
			return result;
		};
		auto update = [selectedRevisions, project, pdf, compare, restore] {
			QList<QJsonObject> const selection = selectedRevisions();
			QJsonObject const rev = selection.value(0);
			bool const hasLyx = field(rev, "layer") == QStringLiteral("authoring");
			pdf->setEnabled(selection.size() == 1 && !field(rev, "pdfPath").isEmpty());
			compare->setEnabled(selection.size() == 2 && hasLyx
				&& rev.value(QStringLiteral("restorable")).toBool()
				&& selection.value(1).value(QStringLiteral("restorable")).toBool());
			QString const lease = field(objectField(project, "lease"), "state");
			restore->setEnabled(selection.size() == 1 && rev.value(QStringLiteral("restorable")).toBool()
				&& !field(project, "canonicalDigest").isEmpty() && lease == QStringLiteral("idle"));
		};
		QObject::connect(list, &QTreeWidget::itemSelectionChanged, dialog, update);
		QObject::connect(actions, &QDialogButtonBox::rejected, dialog, &QDialog::close);
		QPointer<QDialog> owner(dialog);
		QObject::connect(pdf, &QPushButton::clicked, dialog, [this, owner, route, name, notice, selectedRevisions] {
			QJsonObject const rev = selectedRevisions().value(0);
			QString const layer = field(rev, "layer");
			if (layer != QStringLiteral("authoring") && layer != QStringLiteral("remote")
				&& layer != QStringLiteral("publish"))
				return;
			QUrlQuery query;
			query.addQueryItem(QStringLiteral("revision"), field(rev, "revisionId"));
			notice->setText(qt_("Loading the saved PDF…"));
			client.get(route + QStringLiteral("/pdf/") + layer, [owner, name, notice](WorkbenchReply const & result) {
				if (!owner)
					return;
				if (!result.ok())
					notice->setText(result.error);
				else if (!showPdf(owner, name, result.bytes))
					notice->setText(qt_("Could not open the saved PDF."));
				else
					notice->clear();
			}, query);
		});
		QObject::connect(compare, &QPushButton::clicked, dialog, [this, owner, route, notice, selectedRevisions] {
			QList<QJsonObject> pair = selectedRevisions();
			if (pair.size() != 2)
				return;
			if (field(pair.at(0), "createdAt") > field(pair.at(1), "createdAt"))
				pair.swapItemsAt(0, 1);
			QUrlQuery query;
			query.addQueryItem(QStringLiteral("against"), field(pair.at(1), "revisionId"));
			QString const older = QString::fromLatin1(QUrl::toPercentEncoding(field(pair.at(0), "revisionId")));
			client.get(route + QStringLiteral("/revisions/") + older + QStringLiteral("/compare"),
				[owner, notice](WorkbenchReply const & result) {
					if (!owner)
						return;
					if (!result.ok()) {
						notice->setText(result.error);
						return;
					}
					auto * diff = new QDialog(owner);
					diff->setAttribute(Qt::WA_DeleteOnClose);
					diff->setWindowTitle(qt_("LyX Revision Comparison"));
					auto * content = new QVBoxLayout(diff);
					content->addWidget(new QLabel(qt_("%1 lines added, %2 lines removed")
						.arg(result.data.value(QStringLiteral("addedLines")).toInt())
						.arg(result.data.value(QStringLiteral("removedLines")).toInt()), diff));
					auto * text = new QPlainTextEdit(diff);
					text->setReadOnly(true);
					QStringList lines;
					for (QJsonValue const item : result.data.value(QStringLiteral("chunks")).toArray()) {
						QJsonObject const chunk = item.toObject();
						QString const sign = field(chunk, "type") == QStringLiteral("added")
							? QStringLiteral("+ ") : QStringLiteral("- ");
						QStringList const pieces = field(chunk, "value").split(QLatin1Char('\n'));
						for (QString const & line : pieces)
							lines.append(sign + line);
					}
					text->setPlainText(lines.join(QLatin1Char('\n')));
					content->addWidget(text);
					diff->resize(760, 540);
					diff->show();
				}, query);
		});
		QObject::connect(restore, &QPushButton::clicked, dialog, [this, owner, route, project, restore, notice, selectedRevisions] {
			QString const revision = field(selectedRevisions().value(0), "revisionId");
			if (QMessageBox::question(owner, qt_("Restore LyX Revision"),
			    qt_("Replace the current LyX document with the selected saved revision?"),
			    QMessageBox::Yes | QMessageBox::Cancel, QMessageBox::Cancel) != QMessageBox::Yes)
				return;
			restore->setEnabled(false);
			client.post(route + QStringLiteral("/authoring/restore"),
				{{QStringLiteral("revisionId"), revision}, {QStringLiteral("expectedCurrentDigest"), field(project, "canonicalDigest")},
				 {QStringLiteral("rebuild"), false}},
				[this, owner, notice](WorkbenchReply const & result) {
					if (owner)
						notice->setText(result.ok() ? qt_("Restored the saved LyX revision.") : result.error);
					if (result.ok() && !loading)
						fetchProjects(false);
				});
		});
		update();
		dialog->resize(750, 420);
		dialog->show();
	});
}


GuiProjectDashboard::GuiProjectDashboard() : d(new Private(this))
{
	setObjectName(QStringLiteral("superLyXProjectDashboard"));
	setWindowTitle(QStringLiteral("SuperLyX"));
	setMinimumHeight(340);
	resize(1000, 620);
	d->applyAppearance();
	d->projects->setFocus();
#ifdef Q_OS_WIN
	d->installTray();
#endif
}


GuiProjectDashboard::~GuiProjectDashboard() = default;

#ifdef Q_OS_WIN
void GuiProjectDashboard::registerManagedEditor(QWidget * editor)
{
	SetPropW(reinterpret_cast<HWND>(editor->winId()), editorWindowTag().toStdWString().c_str(),
		reinterpret_cast<HANDLE>(1));
}
#endif


void GuiProjectDashboard::changeEvent(QEvent * event)
{
	QWidget::changeEvent(event);
	if (event->type() == QEvent::ApplicationPaletteChange || event->type() == QEvent::PaletteChange)
		QTimer::singleShot(0, this, [this] { d->applyAppearance(); });
}


void GuiProjectDashboard::showDashboard()
{
	if (isMinimized())
		showNormal();
	else
		show();
	raise();
	activateWindow();
	if (!d->connected)
		d->reload();
	else if (!d->loading)
		d->fetchProjects(false, true);
}


void GuiProjectDashboard::configureSyncButton(QToolButton * button, std::function<void()> start)
{
	button->setText(qt_("Sync with Overleaf"));
	button->setToolTip(button->text());
	QObject::connect(button, &QToolButton::clicked, button, std::move(start));
}


void GuiProjectDashboard::startNativeSync(QWidget * parent, QString const & baseUrl,
	QString const & id, QString const & launchId, QByteArray const & capability,
	QString const & expectedDiskSha256, SyncProgress progress, SyncAdoption adopt,
	SyncCompletion completion, bool automatic)
{
	if (!parent || id.isEmpty() || launchId.isEmpty() || capability.isEmpty() || loopbackOrigin(baseUrl).isEmpty()) {
		completion({false, qt_("This editor does not have an active SuperLyX project connection."), true});
		return;
	}
	auto * run = new SyncRun(parent, id, id, std::move(progress), std::move(completion));
	run->startNative(baseUrl, launchId, capability, expectedDiskSha256, std::move(adopt), automatic);
}


void GuiProjectDashboard::checkNativeAutoSync(QWidget * parent, QString const & baseUrl,
	QString const & id, QString const & launchId, QByteArray const & capability, AutoSyncCheck completion)
{
	auto * client = new WorkbenchClient(parent);
	client->bindLaunch(baseUrl, launchId, capability);
	client->get(projectRoute(id) + QStringLiteral("/sync/automatic-check"),
		[client, completion = std::move(completion)](WorkbenchReply const & reply) {
			client->deleteLater();
			QString const status = field(reply.data, "status");
			if (reply.ok() && status == QStringLiteral("changed"))
				completion(AutoSyncState::Changed, {});
			else if (reply.ok() && (status == QStringLiteral("unchanged") || status == QStringLiteral("deferred")))
				completion(AutoSyncState::Unchanged, {});
			else if (reply.ok() && status == QStringLiteral("manual-required"))
				completion(AutoSyncState::ManualRequired, qt_("Overleaf changes need review. Click Sync with Overleaf to review them."));
			else
				completion(AutoSyncState::Failed, reply.error.isEmpty() ? qt_("Sync could not be completed.") : reply.error);
		}, {}, 20000);
}

} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

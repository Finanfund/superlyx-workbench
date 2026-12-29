// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include <config.h>

#include "LiveEditingServer.h"

#include "GuiApplication.h"
#include "GuiPdfPreview.h"
#include "GuiView.h"
#include "LiveEditingDocument.h"
#include "LiveEditingHistory.h"
#include "LiveEditingSyntax.h"
#include "SuperLyxManagedAsset.h"

#include "Buffer.h"
#include "BufferList.h"
#include "LiveEditingHighlights.h"
#include "Paragraph.h"
#include "insets/Inset.h"
#include "support/FileName.h"
#include "support/Package.h"
#include "support/qstring_helpers.h"

#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLocalServer>
#include <QLocalSocket>
#include <QPointer>
#include <QSaveFile>
#include <QScopedValueRollback>
#include <QStandardPaths>
#include <QTimer>
#include <QUuid>

#include <algorithm>

namespace lyx::frontend::live {
namespace {

using live_history::LiveEditingHistory;
bool applyingEdit = false;

QJsonObject error(QString const & code, QString const & message)
{
	return {{"ok", false}, {"error", code}, {"message", message}};
}

bool isOverleafSyncOperation(QString const & op)
{
	return op == QStringLiteral("sync_overleaf") || op == QStringLiteral("sync_overleaf_status");
}

QJsonObject overleafSyncRequest(GuiView & view, QJsonObject const & request)
{
	QString const path = request.value("expectedDocumentPath").toString();
	if (path.isEmpty())
		return error("document-path-required", "Provide the exact path reported for the open document.");
	if (request.value("document").toString().isEmpty())
		return error("document-required", "Select the intended live document with lyx_documents first.");
	QJsonObject const target = documentRequest(view, {{"op", "document"}, {"document", request.value("document")}});
	if (!target.value("ok").toBool())
		return target;
	if (target.value("document").toObject().value("path").toString() != path)
		return error("document-path-changed", "The document no longer matches the authorized path.");

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
	if (GuiPdfPreview * preview = view.managedPdfPreview(); preview && preview->managesOverleafDocument(path))
		return preview->liveOverleafSync(request);
	for (int const id : theGuiApp()->viewIds()) {
		GuiView & candidate = theGuiApp()->view(id);
		if (&candidate == &view)
			continue;
		if (GuiPdfPreview * preview = candidate.managedPdfPreview(); preview && preview->managesOverleafDocument(path))
			return preview->liveOverleafSync(request);
	}
#endif
	return error("unmanaged-document", "Open the main document from its Workbench project to synchronize it.");
}


QString journalError(QJsonObject const & reply)
{
	QString const message = reply.value("message").toString();
	return message.isEmpty() ? reply.value("error").toString(QStringLiteral("Revision history is unavailable.")) : message;
}


QString randomId()
{
	return QUuid::createUuid().toString(QUuid::WithoutBraces);
}


void paginate(QJsonObject & result, QString const & key, QJsonObject const & request)
{
	QJsonArray const all = result.value(key).toArray();
	int const offset = std::max(0, request.value("offset").toInt());
	int const limit = std::max(1, std::min(200, request.value("limit").toInt(30)));
	QJsonArray page;
	for (int i = offset; i < all.size() && i - offset < limit; ++i)
		page.append(all.at(i));
	result.insert(key, page);
	result.insert("nextOffset", offset < all.size() && offset + page.size() < all.size()
		? QJsonValue(static_cast<int>(offset + page.size())) : QJsonValue(QJsonValue::Null));
}

QJsonObject sourceOperation(GuiView & view, QJsonObject request, QJsonObject const & document,
                            QString const & path, JournalCallback const & begin = {},
                            JournalCallback const & finish = {}, bool restore = false)
{
	QString const op = request.value("op").toString();
	QString restoredBaseline;
	QString revision;
	bool noOp = false;
	if (op == QStringLiteral("rollback_revision")) {
		revision = request.value("revision").toString();
		if (request.contains("source") || request.contains("replacements"))
			return error("invalid-request", "A rollback uses only the stored revision and current live source.");
		QJsonObject const snapshot = documentRequest(view, {{"op", "snapshot"}, {"document", document.value("id")}});
		if (!snapshot.value("ok").toBool())
			return snapshot;
		if (snapshot.value("sourceHash") != request.value("expectedSourceHash")) {
			QJsonObject changed = error("source_changed", "The live document changed. Read a new snapshot before requesting rollback.");
			changed.insert("sourceHash", snapshot.value("sourceHash"));
			changed.insert("document", document);
			return changed;
		}

		QByteArray proposed;
		QJsonObject plan = LiveEditingHistory::planRollback(path, revision,
			snapshot.value("snapshot").toString().toUtf8(), &proposed);
		if (!plan.value("ok").toBool()) {
			if (!plan.contains("message"))
				plan.insert("message", plan.value("error"));
			plan.insert("document", document);
			return plan;
		}
		noOp = plan.value("noOp").toBool();
		QByteArray before;
		QString historyError;
		if (!LiveEditingHistory::loadBefore(path, revision, &before, &historyError))
			return error("journal-error", historyError);
		restoredBaseline = QString::fromUtf8(before);
		request.insert("op", QStringLiteral("replace_source"));
		request.insert("source", QString::fromUtf8(proposed));
	} else if (restore) {
		revision = request.value("revisionSource").toString();
		QByteArray before;
		QByteArray after;
		QString historyError;
		if (!LiveEditingHistory::loadBefore(path, revision, &before, &historyError)
		    || !LiveEditingHistory::loadAfter(path, revision, &after, &historyError))
			return error("journal-error", historyError);
		QByteArray const source = request.value("source").toString().toUtf8();
		restoredBaseline = QString::fromUtf8(source == before ? before : after);
	}
	QJsonObject result = documentRequest(view, request, begin, finish, restoredBaseline);
	if (!revision.isEmpty())
		result.insert("revertsId", revision);
	if (noOp && result.value("ok").toBool())
		result.insert("noOp", true);
	return result;
}


QJsonObject journalledApply(GuiView & view, QJsonObject const & request,
			   QJsonObject const & document,
			   std::vector<NativeParagraphEdit> const * review = nullptr,
			   bool restore = false)
{
	if (applyingEdit)
		return error("editor-busy", "LyX is finishing another live edit. Retry using the same request ID.");
	QScopedValueRollback<bool> applying(applyingEdit, true);
	QString const op = request.value("op").toString();
	bool const rollback = op == QStringLiteral("rollback_revision");
	bool const sourceEdit = rollback || op == QStringLiteral("replace_source");
	QString const path = liveEditHistoryPath(document);
	QString const name = request.value("name").toString().trimmed();
	QString const requestId = request.value("requestId").toString().toLower();
	if (path.isEmpty() || (!sourceEdit && document.value("unnamed").toBool()))
		return error("unnamed-document", "Give the current document a filename so its revision history can be stored.");
	if (name.isEmpty() || name.size() > 200 || name.contains(QLatin1Char('\n')) || name.contains(QLatin1Char('\r')))
		return error("revision-name-required", "Provide a short, single-line name for this revision.");
	QUuid const uuid(requestId);
	if (uuid.isNull() || uuid.toString(QUuid::WithoutBraces) != requestId)
		return error("request-id-required", "Provide a unique request UUID to identify this submission.");
	QString const source = rollback ? request.value("revision").toString() :
		review || restore ? request.value("revisionSource").toString() : QString();
	QString const kind = review ? QStringLiteral("review") : rollback ? QStringLiteral("rollback") :
		restore ? QStringLiteral("restore") : sourceEdit ? QStringLiteral("source") : QStringLiteral("apply");
	QJsonArray editPayload = request.value("edits").toArray();
	if (review) {
		for (NativeParagraphEdit const & edit : *review)
			editPayload.append(QJsonObject{{"id", edit.id}, {"hash", edit.hash},
				{"replacementHash", nativeParagraphHash(edit.replacement->inInset().buffer(), *edit.replacement)}});
	}
	QJsonObject identity{{"name", name}, {"edits", editPayload}, {"source", source}};
	if (sourceEdit) {
		identity = {{"kind", kind}, {"name", name}, {"revision", source},
			{"expectedSourceHash", request.value("expectedSourceHash")},
			{"source", request.value("source")}, {"replacements", request.value("replacements")}};
	}
	QByteArray const payload = QJsonDocument(identity).toJson(QJsonDocument::Compact);
	QJsonObject const previous = LiveEditingHistory::lookupRequest(path, requestId, payload);
	if (!previous.value("ok").toBool())
		return error("journal-error", journalError(previous));
	if (previous.value("found").toBool()) {
		if (previous.value("state").toString() == QStringLiteral("complete")) {
			QJsonObject replay{{"ok", true}, {"applied", true}, {"document", document}, {"replayed", true},
				{"revision", previous.value("id")}};
			if (sourceEdit) {
				QJsonObject const live = documentRequest(view, {{"op", "snapshot"}, {"document", document.value("id")}});
				replay.insert("sourceHash", live.value("sourceHash"));
				QJsonObject const entry = LiveEditingHistory::get(path, previous.value("id").toString()).value("entry").toObject();
				replay.insert("resultSourceHash", entry.value("afterSourceHash"));
				if (live.value("sourceHash").isString() && entry.value("afterSourceHash").isString())
					replay.insert("currentMatchesRevision", live.value("sourceHash") == entry.value("afterSourceHash"));
			}
			if (!source.isEmpty())
				replay.insert("revertsId", source);
			return replay;
		}
		return {{"ok", false}, {"error", "recovery-required"},
			{"message", "This submission has a recovery snapshot. Check the live document before issuing a new edit."},
			{"revision", previous.value("id")}, {"document", document}};
	}

	QString revision;
	JournalCallback const begin = [&](QJsonObject const & prepared) {
		QJsonObject const saved = LiveEditingHistory::begin(path,
			prepared.value("snapshot").toString().toUtf8(), prepared.value("changes").toArray(),
			requestId, name, kind, source, payload, prepared.value("plannedSnapshot").toString().toUtf8());
		if (!saved.value("ok").toBool())
			return journalError(saved);
		if (saved.value("replayed").toBool())
			return QStringLiteral("This edit has already been prepared by another LyX instance.");
		revision = saved.value("id").toString();
		return QString();
	};
	JournalCallback const finish = [&](QJsonObject const & committed) {
		QJsonArray const changes = committed.value("changes").toArray();
		QByteArray const snapshot = committed.value("snapshot").toString().toUtf8();
		QJsonObject const saved = LiveEditingHistory::finish(path, revision, snapshot, changes);
		if (!saved.value("ok").toBool())
			return journalError(saved);
		if (kind == QStringLiteral("apply") || kind == QStringLiteral("source"))
			if (Buffer * buffer = theBufferList().getBuffer(support::FileName(fromqstr(path))))
				liveEditingHighlights::setLiveRevision(*buffer, revision);
		return QString();
	};
	QJsonObject result = sourceEdit ? sourceOperation(view, request, document, path, begin, finish, restore)
		: review ? nativeReviewRequest(view, request, *review, begin, finish) : documentRequest(view, request, begin, finish);
	if (!revision.isEmpty())
		result.insert("revision", revision);
	return result;
}


class LiveEditingServer : public QObject {
public:
	explicit LiveEditingServer(GuiApplication & app) : QObject(&app), app_(app)
	{
		QLocalServer * listener = new QLocalServer(this);
		listener->setSocketOptions(QLocalServer::UserAccessOption);
		listener->setMaxPendingConnections(16);
		QString const instance = randomId();
		if (!listener->listen(QStringLiteral("LyX.Live.") + instance))
			return;

		QString directory = qEnvironmentVariable("LYX_LIVE_EDITING_DIRECTORY");
		if (directory.isEmpty())
			directory = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation)
				+ QStringLiteral("/LyX/live-editing");
		if (!QDir::isAbsolutePath(directory) || !QDir().mkpath(directory)) {
			listener->close();
			return;
		}
		token_ = randomId() + randomId();
		token_.remove(QLatin1Char('-'));
		QString const descriptor = QDir(directory).filePath(instance + QStringLiteral(".json"));
		QSaveFile file(descriptor);
		QJsonObject const details{{"version", 1}, {"instance", instance}, {"bindDocumentPath", true},
			{"sourceEditing", true}, {"managedAssets", true}, {"saveDocument", true},
			{"syncOverleaf", true}, {"semanticAssetNames", true},
			{"pid", static_cast<double>(QCoreApplication::applicationPid())},
			{"endpoint", listener->fullServerName()}, {"token", token_}};
		QByteArray const data = QJsonDocument(details).toJson(QJsonDocument::Compact);
		if (!file.open(QIODevice::WriteOnly)
		    || !file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner)
		    || file.write(data) != data.size() || !file.commit()) {
			listener->close();
			return;
		}
		descriptor_ = descriptor;
		connect(listener, &QLocalServer::newConnection, this, [this, listener] {
			while (listener->hasPendingConnections())
				serve(listener->nextPendingConnection());
		});
	}

	~LiveEditingServer() override
	{
		if (!descriptor_.isEmpty())
			QFile::remove(descriptor_);
	}

private:
	static constexpr qint64 MaxRequest = 16 * 1024 * 1024;
	static constexpr qint64 MaxResponse = 64 * 1024 * 1024;

	void serve(QLocalSocket * socket)
	{
		socket->setReadBufferSize(MaxRequest + 1);
		QTimer * deadline = new QTimer(socket);
		deadline->setSingleShot(true);
		connect(deadline, &QTimer::timeout, socket, &QLocalSocket::abort);
		connect(socket, &QLocalSocket::disconnected, socket, &QObject::deleteLater);
		deadline->start(30000);

		auto receive = [this, socket, deadline] {
			if (socket->property("liveRequestReceived").toBool())
				return;
			if (!socket->canReadLine() && socket->bytesAvailable() <= MaxRequest)
				return;
			socket->setProperty("liveRequestReceived", true);
			QPointer<QLocalSocket> const connection(socket);
			QPointer<QTimer> const timeout(deadline);
			QJsonObject reply;
			if (socket->bytesAvailable() > MaxRequest) {
				reply = error("request-too-large", "The local LyX request exceeds 16 MiB.");
			} else {
				QJsonDocument const request = QJsonDocument::fromJson(socket->readLine());
				reply = request.isObject()
					? dispatch(request.object())
					: error("invalid-request", "Expected one JSON object.");
			}
			if (!connection || connection->state() != QLocalSocket::ConnectedState)
				return;
			QByteArray data = QJsonDocument(reply).toJson(QJsonDocument::Compact);
		if (data.size() >= MaxResponse) {
			if (reply.value("applied").toBool()) {
				reply.remove("changes");
				reply.insert("message", "Edit applied. Use revision history to read its changes.");
			} else {
				reply = error("response-too-large", "Use the paginated paragraph reader for this document.");
			}
			data = QJsonDocument(reply).toJson(QJsonDocument::Compact);
		}
			data.append('\n');
			if (timeout)
				timeout->start(30000);
			connection->write(data);
			connection->disconnectFromServer();
		};
		connect(socket, &QLocalSocket::readyRead, socket, receive);
		receive();
	}

	QJsonObject dispatch(QJsonObject request)
	{
		if (request.take("token").toString() != token_)
			return error("unauthorized", "This request does not belong to the current LyX instance.");
		QString const op = request.value("op").toString();
		if (op == QStringLiteral("syntax"))
			return validateSyntax(request);
		if (op != QStringLiteral("documents") && request.value("document").toString().isEmpty())
			return error("document-required", "Select the intended live document with lyx_documents first.");
		if (busy_ || applyingEdit)
			return error("editor-busy", "LyX is finishing another live edit. Retry using the same request ID.");
		QScopedValueRollback<bool> busy(busy_, true);
		GuiView * view = app_.currentView();
		if (!view) {
			QList<int> const ids = app_.viewIds();
			if (!ids.isEmpty())
				view = &app_.view(ids.first());
		}
		if (!view)
			return op == QStringLiteral("documents") ? QJsonObject{{"ok", true}, {"documents", QJsonArray()}}
				: error("no-document", "Open the requested document in LyX.");
		QJsonValue const expectedPath = request.value("expectedDocumentPath");
		if (!isOverleafSyncOperation(op) && !expectedPath.isUndefined()) {
			QJsonObject const identity = documentRequest(*view, {{"op", "document"},
				{"document", request.value("document")}});
			QString const actualPath = identity.value("document").toObject().value("path").toString();
			if (actualPath.isEmpty() || actualPath != expectedPath.toString())
				return error("document-path-changed", "The document no longer matches the authorized path.");
		}
		if (liveDocumentHasActiveNativeEdit(*view, request.value("document").toString()))
			return error("editor-busy", "LyX is finishing a native edit. Retry after that edit completes.");
		return handleLiveRequest(*view, request);
	}

	GuiApplication & app_;
	QString token_;
	QString descriptor_;
	bool busy_ = false;
};

} // namespace


void startLiveEditingServer(GuiApplication & app)
{
#ifdef Q_OS_WIN
	// The custom Windows build exposes only a same-user named pipe.
	if (!app.property("liveEditingServerStarted").toBool()) {
		new LiveEditingServer(app);
		app.setProperty("liveEditingServerStarted", true);
	}
#else
	(void) app;
#endif
}


QJsonObject handleLiveRequest(GuiView & view, QJsonObject const & request)
{
	QString const op = request.value("op").toString();
	if (isOverleafSyncOperation(op))
		return overleafSyncRequest(view, request);
	bool const sourceEdit = op == QStringLiteral("replace_source") || op == QStringLiteral("rollback_revision");
	bool const asset = op == QStringLiteral("stage_asset");
	if (!sourceEdit && !asset && op != QStringLiteral("apply") && op != QStringLiteral("history") && op != QStringLiteral("revision"))
		return documentRequest(view, request);
	QJsonObject const target = documentRequest(view, QJsonObject{{"op", "document"},
		{"document", request.value("document")}});
	if (!target.value("ok").toBool())
		return target;
	QJsonObject const document = target.value("document").toObject();
	if (asset) {
		if (document.value("readOnly").toBool())
			return error("read_only", "This live document is read-only.");
		if (document.value("unnamed").toBool())
			return error("unnamed-document", "Save this document before staging an image.");
		QString const profilePath = toqstr(support::package().user_support().absFileName());
		QJsonObject result = stageSuperLyxManagedAsset(document.value("path").toString(), request, profilePath);
		result.insert("document", document);
		return result;
	}
	QString const path = liveEditHistoryPath(document);
	if (sourceEdit) {
		QJsonValue const validateOnly = request.value("validateOnly");
		if (!validateOnly.isUndefined() && !validateOnly.isBool())
			return error("invalid-request", "validateOnly must be a boolean.");
		if (validateOnly.toBool())
			return sourceOperation(view, request, document, path);
		return journalledApply(view, request, document);
	}
	if (op == QStringLiteral("apply"))
		return journalledApply(view, request, document);
	if (path.isEmpty())
		return error("unnamed-document", "This document does not have a revision history yet.");
	QJsonObject result = op == QStringLiteral("history") ? LiveEditingHistory::list(path)
		: LiveEditingHistory::get(path, request.value("revision").toString());
	if (!result.value("ok").toBool())
		return error("journal-error", journalError(result));
	if (op == QStringLiteral("history")) {
		paginate(result, QStringLiteral("entries"), request);
	} else {
		QJsonObject entry = result.value("entry").toObject();
		paginate(entry, QStringLiteral("changes"), request);
		result.insert("entry", entry);
	}
	result.insert("document", document);
	return result;
}

QString liveEditHistoryPath(QJsonObject const & document)
{
	if (!document.value("unnamed").toBool())
		return document.value("path").toString();
	QString const id = document.value("id").toString();
	QString const data = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation);
	if (id.isEmpty() || data.isEmpty())
		return {};
	// Untitled names can repeat across launches. The buffer session gives
	// each untitled buffer a unique journal without reserving a document path.
	return QDir(data).filePath(QStringLiteral("LyX/untitled-sessions/") + id + QStringLiteral(".lyx"));
}


QJsonObject handleLiveSourceRestore(GuiView & view, QJsonObject const & request)
{
	if (request.value("document").toString().isEmpty())
		return error("document-required", "Select the live document to restore.");
	if (!request.value("source").isString() || request.value("revisionSource").toString().isEmpty()
	    || request.contains("replacements") || request.contains("validateOnly"))
		return error("invalid-request", "A native restore requires a source string and the reviewed revision.");
	QJsonObject const target = documentRequest(view, {{"op", "document"}, {"document", request.value("document")}});
	if (!target.value("ok").toBool())
		return target;
	QJsonObject replaced = request;
	replaced.insert("op", QStringLiteral("replace_source"));
	return journalledApply(view, replaced, target.value("document").toObject(), nullptr, true);
}


QJsonObject handleLiveReviewRequest(GuiView & view, QJsonObject const & request,
				   std::vector<NativeParagraphEdit> const & edits)
{
	QJsonObject const target = documentRequest(view, QJsonObject{{"op", "document"},
		{"document", request.value("document")}});
	if (!target.value("ok").toBool())
		return target;
	if (std::any_of(edits.begin(), edits.end(), [](NativeParagraphEdit const & edit) {
			return !edit.baseline || !edit.replacement;
		}))
		return error("invalid-revision", "The revision paragraph is not available.");
	return journalledApply(view, request, target.value("document").toObject(), &edits);
}


void restoreLiveEditingHighlights(Buffer & buffer)
{
	if (buffer.isInternal() || buffer.isUnnamed())
		return;
	QString const path = toqstr(buffer.absFileName());
	QJsonArray const entries = LiveEditingHistory::list(path).value("entries").toArray();
	for (auto const entry : entries) {
		QJsonObject const summary = entry.toObject();
		QString const kind = summary.value("kind").toString();
		bool const source = kind == QStringLiteral("source");
		if (summary.value("state").toString() != QStringLiteral("complete")
		    || (!source && kind != QStringLiteral("apply")))
			continue;
		liveEditingHighlights::setLiveRevision(buffer, summary.value("id").toString());
		break;
	}
}

} // namespace lyx::frontend::live

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

// -*- C++ -*-

#ifndef LIVEEDITINGHISTORY_H
#define LIVEEDITINGHISTORY_H

#include <QByteArray>
#include <QJsonArray>
#include <QJsonObject>
#include <QString>

namespace lyx {
namespace frontend {
namespace live_history {

class LiveEditingHistory {
public:
	// The same normalized request payload must be used for lookup and begin.
	// The payload is hashed and never persisted verbatim.
	static QJsonObject lookupRequest(QString const & documentPath,
		QString const & requestId, QByteArray const & requestPayload);
	static QJsonObject begin(QString const & documentPath, QByteArray const & before,
		QJsonArray const & changes, QString const & requestId, QString const & name,
		QString const & kind = QStringLiteral("apply"), QString const & revertsId = {},
		QByteArray const & requestPayload = {}, QByteArray const & plannedAfter = {});
	static QJsonObject finish(QString const & documentPath, QString const & id,
		QByteArray const & after, QJsonArray const & changes);

	static QJsonObject list(QString const & documentPath);
	static QJsonObject get(QString const & documentPath, QString const & id);
	static QJsonArray sourceChanges(QByteArray const & before, QByteArray const & after);

	// Invert one complete revision against the current live source. The caller
	// validates and journals the result before changing the buffer.
	static QJsonObject planRollback(QString const & documentPath, QString const & id,
		QByteArray const & current, QByteArray * replacement);

	// The native revision viewer and rollback planner can read retained sources.
	static bool loadBefore(QString const & documentPath, QString const & id,
		QByteArray * out, QString * error);
	static bool loadAfter(QString const & documentPath, QString const & id,
		QByteArray * out, QString * error);
};

} // namespace live_history
} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

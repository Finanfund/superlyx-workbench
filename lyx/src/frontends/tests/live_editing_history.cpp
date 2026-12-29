// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/LiveEditingHistory.h"
#include "../../LiveEditingDiff.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QStandardPaths>
#include <QTemporaryDir>

#include <cstdlib>
#include <iostream>
#include <string>

using lyx::frontend::live_history::LiveEditingHistory;

namespace {

void require(bool condition, char const * message)
{
	if (condition)
		return;
	std::cerr << message << '\n';
	std::exit(1);
}

void requireDiff(std::u32string const & before, std::u32string const & after,
	std::vector<lyx::liveEditingDiff::Span> const & expected)
{
	auto const spans = lyx::liveEditingDiff::changedSpans(before.size(), after.size(),
		[&](size_t a, size_t b) { return before[a] == after[b]; });
	require(spans.size() == expected.size(), "Unexpected number of review spans");
	for (size_t i = 0; i < spans.size(); ++i) {
		auto const & actual = spans[i];
		auto const & wanted = expected[i];
		require(actual.beforeBegin == wanted.beforeBegin && actual.beforeEnd == wanted.beforeEnd
			&& actual.afterBegin == wanted.afterBegin && actual.afterEnd == wanted.afterEnd,
			"A diff span highlighted the wrong character range");
		require(actual.exact == wanted.exact, "The diff misclassified a range's precision");
	}
}

void writeFile(QString const & path, QByteArray const & bytes)
{
	QFile file(path);
	require(file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size() && file.flush(),
		"Could not create a fixture file");
}

QByteArray readFile(QString const & path)
{
	QFile file(path);
	require(file.open(QIODevice::ReadOnly), "Could not read a fixture file");
	return file.readAll();
}

QString prepare(QString const & path, QByteArray const & before, QByteArray const & after,
	QString const & name, QString const & kind = QStringLiteral("source"), QString const & revertsId = {})
{
	QJsonArray const changes = LiveEditingHistory::sourceChanges(before, after);
	require(!changes.isEmpty(), "The source diff is empty");
	QJsonObject const prepared = LiveEditingHistory::begin(path, before, changes,
		name, name, kind, revertsId, name.toUtf8(), after);
	if (!prepared.value("ok").toBool())
		std::cerr << prepared.value("error").toString().toStdString() << '\n';
	require(prepared.value("ok").toBool() && prepared.value("state").toString() == "prepared",
		"The revision was not prepared");
	return prepared.value("id").toString();
}

void finish(QString const & path, QString const & revision, QByteArray const & before, QByteArray const & after)
{
	QJsonObject const finished = LiveEditingHistory::finish(path, revision, after,
		LiveEditingHistory::sourceChanges(before, after));
	require(finished.value("ok").toBool() && finished.value("state").toString() == "complete",
		"The prepared revision was not finished");
}

} // namespace

int main(int argc, char ** argv)
{
	QCoreApplication app(argc, argv);
	requireDiff(U"unchanged", U"unchanged", {});
	requireDiff(U"prefix\U0001f642suffix", U"prefix\U0001f603suffix", {{6, 7, 6, 7}});
	requireDiff(U"Keep \u4e2d\u6587 fox; old end.", U"Keep \u4e2d\u6587 cat; new end.",
		{{8, 11, 8, 11}, {13, 16, 13, 16}});
	requireDiff(U"one DROP | two", U"one  | two +", {{4, 8, 4, 4}, {14, 14, 10, 12}});
	std::u32string const inserted(400, U'x');
	requireDiff(U"start!end", U"start!" + inserted + U"end", {{6, 6, 6, 406}});
	requireDiff(U"start!" + inserted + U" common " + inserted + U"end",
		U"start!" + std::u32string(400, U'y') + U" common end", {{6, 814, 6, 414, false}});
	QStandardPaths::setTestModeEnabled(true);
	QTemporaryDir fixture;
	require(fixture.isValid(), "Could not create the fixture directory");
	QDir const root(fixture.path());
	QString const project = QStringLiteral("history-fixture");
	QString const data = root.filePath(QStringLiteral("projects/") + project);
	require(QDir().mkpath(data), "Could not create the fixture project directory");
	qputenv("SUPERLYX_RUNTIME_ROOT", fixture.path().toUtf8());
	QString const otherRuntime = root.filePath(QStringLiteral("other-runtime"));
	require(QDir().mkpath(otherRuntime), "Could not create the competing runtime fixture");
	qputenv("WORKBENCH_RUNTIME_ROOT", otherRuntime.toUtf8());
	QString const path = root.filePath(QStringLiteral("example.lyx"));
	QJsonObject const registered{{"projectId", project}, {"canonicalLyxPath", path}, {"dataRoot", data}};
	QJsonObject const registry{{"schemaVersion", 1}, {"projects", QJsonObject{{project, registered}}}};
	writeFile(root.filePath(QStringLiteral("projects.json")), QJsonDocument(registry).toJson());

	QByteArray const before =
		"# Fixture\n\\lyxformat 620\n\\begin_document\n\\begin_body\n"
		"\\begin_layout Standard\nIntroduction\n\\end_layout\n\n"
		"\\begin_layout Standard\n\\begin_inset Float figure\nstatus open\n\n"
		"\\begin_layout Plain Layout\n\\begin_inset Graphics\n\tfilename old.png\n\\end_inset\n\n"
		"\\end_layout\n\\begin_layout Plain Layout\n\\begin_inset Caption Standard\n"
		"\\begin_layout Plain Layout\nOriginal caption\n\\end_layout\n\n\\end_inset\n"
		"\\end_layout\n\\end_inset\n\\end_layout\n"
		"\\begin_layout Standard\nOriginal note\n\\end_layout\n\\end_body\n\\end_document\n";
	writeFile(path, before);
	QByteArray after = before;
	after.replace("\tfilename old.png\n", "\tfilename new.png\n\twidth 85col%\n");
	after.replace("Original caption", "Revised caption");
	QJsonArray const changes = LiveEditingHistory::sourceChanges(before, after);
	require(changes.size() == 2, "The graphics and caption edits were not represented as separate hunks");
	require(changes.at(0).toObject().value("afterCount").toInt() == 2 &&
		changes.at(1).toObject().value("before").toString() == "Original caption\n",
		"The source diff lost the changed lines");

	QString const roundOne = prepare(path, before, after, QStringLiteral("Figure and caption"));
	QDir const recorded(QDir(data).filePath(QStringLiteral("native-live-history/") + roundOne));
	require(qUncompress(readFile(recorded.filePath(QStringLiteral("recovery.lyx.qz")))) == before,
		"The pre-edit source was not persisted before the edit");
	require(qUncompress(readFile(recorded.filePath(QStringLiteral("proposal.lyx.qz")))) == after,
		"The exact proposed source was not persisted before the edit");
	QJsonObject const prepared = QJsonDocument::fromJson(readFile(recorded.filePath(QStringLiteral("prepared.json")))).object();
	require(prepared.value("changes").toArray() == changes, "The pre-edit diff was not persisted before the edit");
	QByteArray candidate;
	require(!LiveEditingHistory::planRollback(path, roundOne, after, &candidate).value("ok").toBool() && candidate.isEmpty(),
		"An incomplete revision was accepted for rollback");
	require(!LiveEditingHistory::finish(path, roundOne, after + '\n', changes).value("ok").toBool(),
		"A different after source was accepted against the prepared plan");
	finish(path, roundOne, before, after);

	QByteArray roundTwoSource = after;
	roundTwoSource.replace("Original note", "Later round note");
	QString const roundTwo = prepare(path, after, roundTwoSource, QStringLiteral("Later note"));
	finish(path, roundTwo, after, roundTwoSource);

	QByteArray current = roundTwoSource;
	current.replace("Introduction", "Unsaved introduction");
	QByteArray expected = before;
	expected.replace("Introduction", "Unsaved introduction");
	expected.replace("Original note", "Later round note");
	QJsonObject const rollback = LiveEditingHistory::planRollback(path, roundOne, current, &candidate);
	require(rollback.value("ok").toBool() && candidate == expected &&
		rollback.value("sourceHash") != rollback.value("resultSourceHash"),
		"Rolling back the earlier structural edit lost a later edit or unsaved change");
	QString const reversed = prepare(path, current, candidate, QStringLiteral("Undo figure and caption"),
		QStringLiteral("rollback"), roundOne);
	finish(path, reversed, current, candidate);
	QJsonObject const reversedEntry = LiveEditingHistory::get(path, reversed).value("entry").toObject();
	require(reversedEntry.value("revertsId") == roundOne && reversedEntry.value("kind").toString() == "rollback",
		"The rollback was not recorded as an independent named revision");
	QByteArray reapplied;
	require(LiveEditingHistory::planRollback(path, reversed, candidate, &reapplied).value("ok").toBool() && reapplied == current,
		"A rollback revision could not itself be rolled back");

	QByteArray overlapping = roundTwoSource;
	overlapping.replace("Revised caption", "User's unsaved caption");
	QJsonObject const conflict = LiveEditingHistory::planRollback(path, roundOne, overlapping, &candidate);
	require(!conflict.value("ok").toBool() && !conflict.value("conflicts").toArray().isEmpty() && candidate.isEmpty(),
		"The rollback accepted an overlapping unsaved caption edit");

	QByteArray const repeatedBefore("Intro\nEarlier text\nDuplicate\nOutro\n");
	QByteArray const repeatedAfter("Intro\nDuplicate\nDuplicate\nOutro\n");
	QByteArray const repeatedCurrent("Intro\nDuplicate\nOutro\n");
	QString const repeated = prepare(path, repeatedBefore, repeatedAfter, QStringLiteral("Repeated line"));
	finish(path, repeated, repeatedBefore, repeatedAfter);
	require(!LiveEditingHistory::planRollback(path, repeated, repeatedCurrent, &candidate).value("ok").toBool() && candidate.isEmpty(),
		"The rollback accepted an ambiguous deletion of a duplicate line");

	QByteArray retainedBefore;
	QByteArray retainedAfter;
	require(LiveEditingHistory::loadBefore(path, roundOne, &retainedBefore, nullptr) && retainedBefore == before &&
		LiveEditingHistory::loadAfter(path, roundOne, &retainedAfter, nullptr) && retainedAfter == after,
		"Rollback changed the original revision snapshots");
	require(readFile(path) == before, "The history operation modified the original document file");

	QString const standalone = root.filePath(QStringLiteral("standalone.lyx"));
	writeFile(standalone, before);
	QString const standaloneRevision = prepare(standalone, before, after, QStringLiteral("Standalone edit"));
	finish(standalone, standaloneRevision, before, after);
	QString standaloneIdentity = QFileInfo(standalone).canonicalFilePath();
#ifdef Q_OS_WIN
	standaloneIdentity = standaloneIdentity.toLower();
#endif
	QString const key = QString::fromLatin1(QCryptographicHash::hash(standaloneIdentity.toUtf8(),
		QCryptographicHash::Sha256).toHex());
	QString const standaloneJournal = QStringLiteral("native-live-history/") + key + '/'
		+ standaloneRevision + QStringLiteral("/entry.json");
	require(QFileInfo::exists(root.filePath(standaloneJournal)),
		"The standalone revision was not stored in the selected SuperLyX runtime");
	require(!QFileInfo::exists(QDir(otherRuntime).filePath(QStringLiteral("native-live-history"))),
		"The standalone revision entered the competing Workbench runtime");

	QString const local = root.filePath(QStringLiteral("local-appdata"));
	qputenv("LOCALAPPDATA", local.toUtf8());
	for (QString const & name : {QStringLiteral("LatexMultimodeWorkbench"), QStringLiteral("LyX")}) {
		QString const legacyRuntime = QDir(local).filePath(name);
		require(QDir().mkpath(legacyRuntime), "Could not create the legacy runtime fixture");
		qputenv("SUPERLYX_RUNTIME_ROOT", legacyRuntime.toUtf8());
		QString const fallbackRevision = prepare(standalone, before, after, QStringLiteral("Isolated default ") + name);
		QString const fallbackEntry = QStringLiteral("SuperLyX/Workbench/native-live-history/")
			+ key + '/' + fallbackRevision + QStringLiteral("/entry.json");
		require(QFileInfo::exists(QDir(local).filePath(fallbackEntry)),
			"An old runtime override did not select the new default location");
		require(!QFileInfo::exists(QDir(legacyRuntime).filePath(QStringLiteral("native-live-history"))),
			"The standalone revision entered the legacy runtime");
	}
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

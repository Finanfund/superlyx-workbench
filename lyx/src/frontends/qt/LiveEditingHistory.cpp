#include <config.h>

#include "LiveEditingHistory.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QLockFile>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QStandardPaths>
#include <QStringList>
#include <QUuid>
#include <QtEndian>

#include <algorithm>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace lyx {
namespace frontend {
namespace live_history {
namespace {

QString const manifestName = QStringLiteral("entry.json");
QString const preparedName = QStringLiteral("prepared.json");
QString const recoveryName = QStringLiteral("recovery.lyx.qz");
QString const proposalName = QStringLiteral("proposal.lyx.qz");
QString const beforeName = QStringLiteral("before.lyx.qz");
QString const afterName = QStringLiteral("after.lyx.qz");
QString const preparedState = QStringLiteral("prepared");
QString const completeState = QStringLiteral("complete");

struct Storage {
	QString root;
	QStringList readRoots;
	QString documentKey;
	QString error;
};

struct Record {
	QString directory;
	QJsonObject manifest;
	QString error;
};

QJsonObject failure(QString const & error)
{
	return {{QStringLiteral("ok"), false}, {QStringLiteral("error"), error}};
}

QString digest(QByteArray const & bytes)
{
	return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

using Lines = std::vector<std::string_view>;

Lines sourceLines(QByteArray const & source)
{
	std::string_view remaining(source.constData(), source.size());
	Lines lines;
	while (!remaining.empty()) {
		auto const newline = remaining.find('\n');
		auto const length = newline == std::string_view::npos ? remaining.size() : newline + 1;
		lines.push_back(remaining.substr(0, length));
		remaining.remove_prefix(length);
	}
	return lines;
}

struct LineRange {
	size_t start;
	size_t end;
};

struct SourceHunk {
	LineRange original;
	LineRange changed;
	LineRange possible;
};

void appendHunk(std::vector<SourceHunk> & hunks, Lines const & base, Lines const & next,
	LineRange original, LineRange changed)
{
	LineRange const originalBounds = original;
	LineRange const changedBounds = changed;
	while (original.start < original.end && changed.start < changed.end
	       && base[original.start] == next[changed.start]) {
		++original.start;
		++changed.start;
	}
	while (original.start < original.end && changed.start < changed.end
	       && base[original.end - 1] == next[changed.end - 1]) {
		--original.end;
		--changed.end;
	}
	if (original.start == original.end && changed.start == changed.end)
		return;

	// An insertion/deletion beside identical lines can have several equivalent
	// locations. Treat the whole span as touched when testing for overlap.
	LineRange possible = original;
	for (size_t leftEnd = original.end, rightEnd = changed.end;
	     possible.start > originalBounds.start && leftEnd > originalBounds.start
	     && rightEnd > changedBounds.start && base[leftEnd - 1] == next[rightEnd - 1];
	     --possible.start, --leftEnd, --rightEnd) {}
	for (size_t leftStart = original.start, rightStart = changed.start, rightEnd = changed.end;
	     possible.end < originalBounds.end && rightEnd < changedBounds.end
	     && base[leftStart] == next[rightStart]; ++possible.end, ++leftStart, ++rightStart, ++rightEnd) {}
	hunks.push_back({original, changed, possible});
}

std::vector<SourceHunk> sourceHunks(Lines const & base, Lines const & next)
{
	struct Occurrences {
		size_t baseCount = 0;
		size_t nextCount = 0;
		size_t nextIndex = 0;
	};
	std::unordered_map<std::string_view, Occurrences> occurrences;
	for (std::string_view const line : base)
		++occurrences[line].baseCount;
	for (size_t index = 0; index < next.size(); ++index) {
		auto const found = occurrences.find(next[index]);
		if (found != occurrences.end()) {
			++found->second.nextCount;
			found->second.nextIndex = index;
		}
	}
	std::vector<std::pair<size_t, size_t>> anchors;
	for (size_t index = 0; index < base.size(); ++index) {
		Occurrences const & use = occurrences.at(base[index]);
		if (use.baseCount == 1 && use.nextCount == 1)
			anchors.emplace_back(index, use.nextIndex);
	}

	// A unique line that moves past another unique line is part of a
	// changed region. Only accept anchors that preserve their relative order
	// with every other candidate on both sides.
	std::vector<size_t> nextMin(anchors.size(), next.size());
	for (size_t i = anchors.size(); i > 1; --i)
		nextMin[i - 2] = std::min(nextMin[i - 1], anchors[i - 1].second);
	std::vector<SourceHunk> hunks;
	size_t baseStart = 0;
	size_t nextStart = 0;
	size_t previousMaximum = 0;
	for (size_t i = 0; i < anchors.size(); ++i) {
		auto const [baseIndex, nextIndex] = anchors[i];
		if ((i == 0 || previousMaximum < nextIndex) && nextIndex < nextMin[i]) {
			appendHunk(hunks, base, next, {baseStart, baseIndex}, {nextStart, nextIndex});
			baseStart = baseIndex + 1;
			nextStart = nextIndex + 1;
		}
		previousMaximum = std::max(previousMaximum, nextIndex);
	}
	appendHunk(hunks, base, next, {baseStart, base.size()}, {nextStart, next.size()});
	return hunks;
}

std::string_view lineBytes(Lines const & lines, LineRange range)
{
	if (range.start == range.end)
		return {};
	char const * const start = lines[range.start].data();
	std::string_view const last = lines[range.end - 1];
	return {start, static_cast<size_t>(last.data() + last.size() - start)};
}

void appendLines(QByteArray & output, Lines const & lines, LineRange range)
{
	std::string_view const bytes = lineBytes(lines, range);
	if (!bytes.empty())
		output.append(bytes.data(), bytes.size());
}

bool precedes(LineRange left, LineRange right)
{
	if (left.end != right.start)
		return left.end < right.start;
	// A shared edge between replacements is safe. Insertions at the same
	// edge can instead depend on the content being removed or restored.
	return left.start < left.end && right.start < right.end;
}

QJsonObject hunkSummary(Lines const & base, Lines const & next, SourceHunk const & hunk)
{
	int constexpr maxBytes = 2048;
	auto snippet = [](std::string_view bytes) {
		size_t cut = std::min(bytes.size(), static_cast<size_t>(maxBytes));
		while (cut < bytes.size() && cut > 0 && (static_cast<unsigned char>(bytes[cut]) & 0xc0) == 0x80)
			--cut;
		return cut == 0 ? QString() : QString::fromUtf8(bytes.data(), static_cast<int>(cut));
	};
	std::string_view const before = lineBytes(base, hunk.original);
	std::string_view const after = lineBytes(next, hunk.changed);
	return {{QStringLiteral("type"), QStringLiteral("source")},
		{QStringLiteral("line"), double(hunk.original.start + 1)},
		{QStringLiteral("afterLine"), double(hunk.changed.start + 1)},
		{QStringLiteral("beforeCount"), double(hunk.original.end - hunk.original.start)},
		{QStringLiteral("afterCount"), double(hunk.changed.end - hunk.changed.start)},
		{QStringLiteral("before"), snippet(before)}, {QStringLiteral("after"), snippet(after)},
		{QStringLiteral("truncated"), before.size() > maxBytes || after.size() > maxBytes}};
}

QString absolutePath(QString const & path)
{
	return QDir::cleanPath(QDir::fromNativeSeparators(QFileInfo(path).absoluteFilePath()));
}

QString comparablePath(QString path)
{
#ifdef Q_OS_WIN
	path = path.toLower();
#endif
	return path;
}

QString documentIdentity(QString const & path)
{
	if (path.isEmpty() || !QDir::isAbsolutePath(QDir::fromNativeSeparators(path)))
		return {};
	QString const canonical = QFileInfo(path).canonicalFilePath();
	return comparablePath(absolutePath(canonical.isEmpty() ? path : canonical));
}

bool linked(QFileInfo const & info)
{
#if QT_VERSION >= QT_VERSION_CHECK(6, 2, 0)
	return info.isSymLink() || info.isJunction();
#else
	return info.isSymLink();
#endif
}

QString journalDirectory(QString const & parent, QString const & leaf,
	bool create, QString & error)
{
	QString const path = QDir(parent).filePath(leaf);
	QFileInfo info(path);
	if (linked(info) || (info.exists() && !info.isDir())) {
		error = QStringLiteral("An unsafe path occupies the LyX edit history directory.");
		return {};
	}
	if (create && !info.exists()) {
		if (!QDir(parent).mkdir(leaf) && !QFileInfo(path).isDir()) {
			error = QStringLiteral("Could not create the LyX edit history directory.");
			return {};
		}
		info.refresh();
		if (linked(info) || !info.isDir()) {
			error = QStringLiteral("An unsafe path occupies the LyX edit history directory.");
			return {};
		}
	}
	return path;
}

bool readBytes(QString const & path, QByteArray & bytes, QString & error)
{
	QFileInfo const info(path);
	QFile file(path);
	if (linked(info) || !info.isFile() || !file.open(QIODevice::ReadOnly)) {
		error = QStringLiteral("Could not open %1 in the LyX edit history.").arg(info.fileName());
		return false;
	}
	bytes = file.readAll();
	if (file.error() != QFileDevice::NoError) {
		error = QStringLiteral("Could not read %1 in the LyX edit history.").arg(info.fileName());
		return false;
	}
	return true;
}

QByteArray jsonBytes(QJsonObject const & object)
{
	return QJsonDocument(object).toJson(QJsonDocument::Indented);
}

QJsonObject readObject(QString const & path, QString & error)
{
	QByteArray bytes;
	if (!readBytes(path, bytes, error))
		return {};
	QJsonDocument const json = QJsonDocument::fromJson(bytes);
	if (!json.isObject())
		error = QStringLiteral("Invalid JSON in %1.").arg(QFileInfo(path).fileName());
	return json.object();
}

bool writeVerified(QString const & path, QByteArray const & bytes, QString & error)
{
	QFileInfo const info(path);
	QSaveFile file(path);
	if (linked(info) || (info.exists() && !info.isFile()) || !file.open(QIODevice::WriteOnly)
#ifndef Q_OS_WIN
	    || !file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner)
#endif
	    || file.write(bytes) != bytes.size() || !file.commit()) {
		error = QStringLiteral("Could not commit %1 in the LyX edit history.").arg(info.fileName());
		return false;
	}
	QByteArray readback;
	if (!readBytes(path, readback, error))
		return false;
	if (readback != bytes) {
		error = QStringLiteral("Verification failed for %1 in the LyX edit history.").arg(info.fileName());
		return false;
	}
	return true;
}

QString workbenchRuntime()
{
	QString local = qEnvironmentVariable("LOCALAPPDATA",
		QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation));
	if (local.isEmpty())
		local = QDir::home().filePath(QStringLiteral("AppData/Local"));
	QString configured = qEnvironmentVariable("SUPERLYX_RUNTIME_ROOT");
	if (configured.isEmpty())
		configured = qEnvironmentVariable("WORKBENCH_RUNTIME_ROOT");
	if (QDir::isAbsolutePath(QDir::fromNativeSeparators(configured))) {
		QString const runtime = documentIdentity(configured);
		bool legacyRuntime = false;
		for (QString const & name : {QStringLiteral("LatexMultimodeWorkbench"), QStringLiteral("LyX")}) {
			QString const legacy = documentIdentity(QDir(local).filePath(name));
			legacyRuntime = legacyRuntime || runtime == legacy || runtime.startsWith(legacy + '/');
		}
		if (!legacyRuntime && !runtime.isEmpty())
			return absolutePath(configured);
	}
	return absolutePath(QDir(local).filePath(QStringLiteral("SuperLyX/Workbench")));
}

QString projectHistory(QString const & runtime, QString const & identity, QString & error)
{
	QString const registryPath = QDir(runtime).filePath(QStringLiteral("projects.json"));
	QFileInfo const registryInfo(registryPath);
	if (!registryInfo.exists() && !linked(registryInfo))
		return {};
	QJsonObject const registry = readObject(registryPath, error);
	if (!error.isEmpty())
		return {};
	if (registry.value(QStringLiteral("schemaVersion")).toInt() != 1
	    || !registry.value(QStringLiteral("projects")).isObject()) {
		error = QStringLiteral("Could not recognize the Workbench project registry.");
		return {};
	}

	QString matchedId;
	QString matchedPath;
	QRegularExpression const projectIdPattern(QStringLiteral("\\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\\z"));
	for (QString const & collection : {QStringLiteral("projects"), QStringLiteral("closedProjects")}) {
		QJsonObject const projects = registry.value(collection).toObject();
		for (auto it = projects.constBegin(); it != projects.constEnd(); ++it) {
			QJsonObject const project = it.value().toObject();
			QString const registered = project.value(QStringLiteral("canonicalLyxPath")).toString();
			if (!QDir::isAbsolutePath(QDir::fromNativeSeparators(registered))
			    || comparablePath(absolutePath(registered)) != identity)
				continue;
			QString const id = it.key();
			if (!matchedId.isEmpty() || !projectIdPattern.match(id).hasMatch()
			    || project.value(QStringLiteral("projectId")).toString() != id) {
				error = QStringLiteral("The Workbench project identity for this LyX document is ambiguous or invalid.");
				return {};
			}
			matchedId = id;
			matchedPath = project.value(QStringLiteral("dataRoot")).toString();
		}
	}
	if (matchedId.isEmpty())
		return {};
	QString const projects = journalDirectory(runtime, QStringLiteral("projects"), false, error);
	if (projects.isEmpty())
		return {};
	QString const project = journalDirectory(projects, matchedId, false, error);
	if (project.isEmpty())
		return {};
	if (!QFileInfo(project).isDir() || matchedPath.isEmpty()
	    || !QDir::isAbsolutePath(QDir::fromNativeSeparators(matchedPath))
	    || comparablePath(absolutePath(matchedPath)) != comparablePath(absolutePath(project))) {
		error = QStringLiteral("Could not verify the Workbench state directory for this LyX document.");
		return {};
	}
	return journalDirectory(project, QStringLiteral("native-live-history"), false, error);
}

Storage storageFor(QString const & documentPath, bool create)
{
	Storage storage;
	QString const identity = documentIdentity(documentPath);
	if (identity.isEmpty()) {
		storage.error = QStringLiteral("An absolute LyX document path is required for edit history.");
		return storage;
	}
	storage.documentKey = digest(identity.toUtf8());
	QString const runtime = workbenchRuntime();
	QString const registered = projectHistory(runtime, identity, storage.error);
	if (!storage.error.isEmpty())
		return storage;

	if (!registered.isEmpty())
		storage.readRoots.append(registered);
	bool const createFallback = create && registered.isEmpty();
	if (createFallback && !QDir().mkpath(runtime)) {
		storage.error = QStringLiteral("Could not create the user data directory for LyX edit history.");
		return storage;
	}
	QString const history = journalDirectory(runtime, QStringLiteral("native-live-history"),
		createFallback, storage.error);
	QString const fallback = history.isEmpty() ? QString() :
		journalDirectory(history, storage.documentKey, createFallback, storage.error);
	if (fallback.isEmpty())
		return storage;
	storage.readRoots.append(fallback);
	storage.root = storage.readRoots.constFirst();
	if (create && !registered.isEmpty()) {
		QFileInfo const info(registered);
		storage.root = journalDirectory(info.absolutePath(), info.fileName(), true, storage.error);
	}
	return storage;
}

bool validId(QString const & id)
{
	static QRegularExpression const pattern(QStringLiteral("\\A[0-9a-f]{64}\\z"));
	return pattern.match(id).hasMatch();
}

QString requestRecordId(QString const & requestId)
{
	return digest(requestId.toUtf8());
}

Record readRecord(QString const & root, QString const & id, QString const & documentKey)
{
	Record record;
	record.directory = journalDirectory(root, id, false, record.error);
	if (!record.error.isEmpty())
		return record;
	QString const path = QDir(record.directory).filePath(manifestName);
	QFileInfo const info(path);
	if (!info.exists() && !linked(info))
		return record;
	record.manifest = readObject(path, record.error);
	if (!record.error.isEmpty())
		return record;
	QString const state = record.manifest.value(QStringLiteral("state")).toString();
	if (record.manifest.value(QStringLiteral("schemaVersion")).toInt() != 1
	    || record.manifest.value(QStringLiteral("id")).toString() != id
	    || record.manifest.value(QStringLiteral("documentKey")).toString() != documentKey
	    || (state != preparedState && state != completeState)
	    || !QDateTime::fromString(record.manifest.value(QStringLiteral("createdAt")).toString(),
		    Qt::ISODateWithMs).isValid())
		record.error = QStringLiteral("Invalid or mismatched LyX edit history entry.");
	return record;
}

Record findRecord(Storage const & storage, QString const & id)
{
	if (!storage.error.isEmpty())
		return {{}, {}, storage.error};
	if (!validId(id))
		return {{}, {}, QStringLiteral("Invalid LyX edit history ID.")};
	Record found;
	for (QString const & root : storage.readRoots) {
		Record const record = readRecord(root, id, storage.documentKey);
		if (!record.error.isEmpty())
			return record;
		if (record.manifest.isEmpty())
			continue;
		if (!found.manifest.isEmpty())
			return {{}, {}, QStringLiteral("Duplicate LyX edit history ID.")};
		found = record;
	}
	return found;
}

QJsonObject summary(QJsonObject const & manifest)
{
	QJsonObject entry;
	for (QString const & key : {QStringLiteral("id"), QStringLiteral("createdAt"),
		QStringLiteral("finishedAt"), QStringLiteral("name"), QStringLiteral("kind"),
		QStringLiteral("revertsId"), QStringLiteral("state"), QStringLiteral("changeCount")}) {
		if (manifest.contains(key))
			entry.insert(key, manifest.value(key));
	}
	entry.insert(QStringLiteral("beforeSourceHash"), manifest.value(QStringLiteral("beforeDigest")));
	if (manifest.contains(QStringLiteral("afterDigest")))
		entry.insert(QStringLiteral("afterSourceHash"), manifest.value(QStringLiteral("afterDigest")));
	return entry;
}

QString diffName(QJsonObject const & manifest)
{
	QDateTime const created = QDateTime::fromString(manifest.value(QStringLiteral("createdAt")).toString(),
		Qt::ISODateWithMs);
	return created.toUTC().toString(QStringLiteral("yyyyMMdd'T'HHmmsszzz'Z'")) + QStringLiteral("-diff.json");
}

QJsonArray recordChanges(Record const & record, QString & error)
{
	bool const complete = record.manifest.value(QStringLiteral("state")).toString() == completeState;
	QString const path = QDir(record.directory).filePath(complete ? diffName(record.manifest) : preparedName);
	QByteArray bytes;
	if (!readBytes(path, bytes, error))
		return {};
	if (digest(bytes) != record.manifest.value(QStringLiteral("diffDigest")).toString()) {
		error = QStringLiteral("The LyX edit history diff failed integrity verification.");
		return {};
	}
	QJsonValue const changes = QJsonDocument::fromJson(bytes).object().value(QStringLiteral("changes"));
	if (!changes.isArray()
	    || changes.toArray().size() != record.manifest.value(QStringLiteral("changeCount")).toInt())
		error = QStringLiteral("The LyX edit history diff is invalid.");
	return changes.toArray();
}

QJsonObject result(QJsonObject const & manifest, bool replayed = false)
{
	return {{QStringLiteral("ok"), true}, {QStringLiteral("found"), true},
		{QStringLiteral("id"), manifest.value(QStringLiteral("id"))},
		{QStringLiteral("state"), manifest.value(QStringLiteral("state"))},
		{QStringLiteral("entry"), summary(manifest)}, {QStringLiteral("replayed"), replayed}};
}

bool readSnapshot(Record const & record, bool after, QByteArray & bytes, QString & error,
	QByteArray * compressedOutput = nullptr)
{
	bool const complete = record.manifest.value(QStringLiteral("state")).toString() == completeState;
	if (after && !complete) {
		error = QStringLiteral("This LyX edit history entry is still prepared.");
		return false;
	}
	QString const name = after ? afterName : (complete ? beforeName : recoveryName);
	QString const side = after ? QStringLiteral("after") : QStringLiteral("before");
	QByteArray compressed;
	if (!readBytes(QDir(record.directory).filePath(name), compressed, error))
		return false;
	double const expected = record.manifest.value(side + QStringLiteral("Bytes")).toDouble();
	if (expected <= 0 || compressed.size() < 4
	    || qFromBigEndian<quint32>(compressed.constData()) != expected) {
		error = QStringLiteral("Invalid LyX edit history snapshot size.");
		return false;
	}
	bytes = qUncompress(compressed);
	if (bytes.size() != expected || digest(bytes) != record.manifest.value(side + QStringLiteral("Digest")).toString()) {
		bytes.clear();
		error = QStringLiteral("The LyX edit history snapshot failed integrity verification.");
		return false;
	}
	if (compressedOutput)
		*compressedOutput = compressed;
	return true;
}

bool loadSnapshot(QString const & path, QString const & id, bool after, QByteArray * out, QString * error)
{
	Record const record = findRecord(storageFor(path, false), id);
	QString issue = record.error;
	if (issue.isEmpty() && record.manifest.isEmpty())
		issue = QStringLiteral("This LyX edit history entry was not found.");
	QByteArray bytes;
	bool const ok = issue.isEmpty() && readSnapshot(record, after, bytes, issue);
	if (out)
		*out = bytes;
	if (error)
		*error = issue;
	return ok;
}

} // namespace

QJsonObject LiveEditingHistory::lookupRequest(QString const & documentPath,
	QString const & requestId, QByteArray const & requestPayload)
{
	if (requestId.isEmpty())
		return {{QStringLiteral("ok"), true}, {QStringLiteral("found"), false}};
	Record const record = findRecord(storageFor(documentPath, false), requestRecordId(requestId));
	if (!record.error.isEmpty())
		return failure(record.error);
	if (record.manifest.isEmpty())
		return {{QStringLiteral("ok"), true}, {QStringLiteral("found"), false}};
	if (record.manifest.value(QStringLiteral("requestDigest")).toString() != digest(requestPayload))
		return failure(QStringLiteral("This LyX edit request ID was already used for a different request."));
	return result(record.manifest, true);
}

QJsonObject LiveEditingHistory::begin(QString const & documentPath, QByteArray const & before,
	QJsonArray const & changes, QString const & requestId, QString const & name,
	QString const & kind, QString const & revertsId, QByteArray const & requestPayload,
	QByteArray const & plannedAfter)
{
	if (before.isEmpty() || changes.isEmpty())
		return failure(QStringLiteral("LyX edit history requires an original snapshot and the planned changes."));
	Storage const storage = storageFor(documentPath, true);
	if (!storage.error.isEmpty())
		return failure(storage.error);
	QLockFile lock(QDir(storage.root).filePath(QStringLiteral("journal.lock")));
	if (!lock.tryLock(0))
		return failure(QStringLiteral("Could not lock the LyX edit history."));

	QString const id = requestRecordId(requestId.isEmpty() ? QUuid::createUuid().toString() : requestId);
	QString const requestDigest = digest(requestPayload);
	QString const beforeDigest = digest(before);
	QString const planDigest = digest(QJsonDocument(changes).toJson(QJsonDocument::Compact));
	QString const plannedAfterDigest = plannedAfter.isEmpty() ? QString() : digest(plannedAfter);
	Record const prior = findRecord(storage, id);
	if (!prior.error.isEmpty())
		return failure(prior.error);
	if (!prior.manifest.isEmpty()) {
		if (prior.manifest.value(QStringLiteral("requestDigest")).toString() != requestDigest
		    || prior.manifest.value(QStringLiteral("beforeDigest")).toString() != beforeDigest
		    || prior.manifest.value(QStringLiteral("planDigest")).toString() != planDigest
		    || prior.manifest.value(QStringLiteral("plannedAfterDigest")).toString() != plannedAfterDigest
		    || prior.manifest.value(QStringLiteral("name")).toString() != name
		    || prior.manifest.value(QStringLiteral("kind")).toString() != kind
		    || prior.manifest.value(QStringLiteral("revertsId")).toString() != revertsId)
			return failure(QStringLiteral("This LyX edit request ID was already used for a different request."));
		return result(prior.manifest, true);
	}

	QString error;
	QDir const dir(journalDirectory(storage.root, id, true, error));
	if (!error.isEmpty())
		return failure(error);
	QJsonObject manifest{{QStringLiteral("schemaVersion"), 1}, {QStringLiteral("id"), id},
		{QStringLiteral("state"), preparedState}, {QStringLiteral("documentKey"), storage.documentKey},
		{QStringLiteral("requestDigest"), requestDigest}, {QStringLiteral("beforeDigest"), beforeDigest},
		{QStringLiteral("planDigest"), planDigest},
		{QStringLiteral("beforeBytes"), double(before.size())},
		{QStringLiteral("createdAt"), QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)},
		{QStringLiteral("name"), name}, {QStringLiteral("kind"), kind},
		{QStringLiteral("revertsId"), revertsId}, {QStringLiteral("changeCount"), double(changes.size())}};
	if (!plannedAfterDigest.isEmpty())
		manifest.insert(QStringLiteral("plannedAfterDigest"), plannedAfterDigest);
	QJsonObject prepared = summary(manifest);
	prepared.insert(QStringLiteral("changes"), changes);
	QByteArray const diff = jsonBytes(prepared);
	manifest.insert(QStringLiteral("diffDigest"), digest(diff));
	QByteArray const compressed = qCompress(before);
	if (compressed.isEmpty())
		return failure(QStringLiteral("Could not compress the original LyX source for recovery."));
	QByteArray const proposal = plannedAfter.isEmpty() ? QByteArray() : qCompress(plannedAfter);
	if (!plannedAfter.isEmpty() && proposal.isEmpty())
		return failure(QStringLiteral("Could not compress the proposed LyX source for recovery."));
	// The manifest is the commit point. A missing manifest means the caller
	// has not received permission to mutate the live document.
	if (!writeVerified(dir.filePath(recoveryName), compressed, error)
	    || (!proposal.isEmpty() && !writeVerified(dir.filePath(proposalName), proposal, error))
	    || !writeVerified(dir.filePath(preparedName), diff, error)
	    || !writeVerified(dir.filePath(manifestName), jsonBytes(manifest), error))
		return failure(error);
	return result(manifest);
}

QJsonObject LiveEditingHistory::finish(QString const & documentPath, QString const & id,
	QByteArray const & after, QJsonArray const & changes)
{
	Storage const storage = storageFor(documentPath, false);
	Record record = findRecord(storage, id);
	if (!record.error.isEmpty())
		return failure(record.error);
	if (record.manifest.isEmpty())
		return failure(QStringLiteral("This LyX edit history entry was not found."));
	QLockFile lock(QDir(QFileInfo(record.directory).absolutePath()).filePath(QStringLiteral("journal.lock")));
	if (!lock.tryLock(0))
		return failure(QStringLiteral("Could not lock the LyX edit history."));
	record = findRecord(storage, id);
	if (!record.error.isEmpty())
		return failure(record.error);
	if (record.manifest.isEmpty())
		return failure(QStringLiteral("This LyX edit history entry was not found."));

	QJsonObject & manifest = record.manifest;
	QString error;
	QJsonArray const stored = recordChanges(record, error);
	if (!error.isEmpty())
		return failure(error);
	QString const afterDigest = digest(after);
	if (manifest.value(QStringLiteral("state")).toString() == completeState) {
		if (manifest.value(QStringLiteral("afterDigest")).toString() != afterDigest || changes != stored)
			return failure(QStringLiteral("This LyX edit history entry is already complete with different changes."));
		return result(manifest, true);
	}
	if (after.isEmpty() || changes.size() != stored.size())
		return failure(QStringLiteral("The completed LyX edit history does not cover the prepared changes."));
	QString const plannedAfterDigest = manifest.value(QStringLiteral("plannedAfterDigest")).toString();
	if (!plannedAfterDigest.isEmpty() && (afterDigest != plannedAfterDigest || changes != stored))
		return failure(QStringLiteral("The resulting LyX source differs from its prepared revision."));

	QByteArray before;
	QByteArray compressedBefore;
	if (!readSnapshot(record, false, before, error, &compressedBefore))
		return failure(error);
	QByteArray const compressedAfter = qCompress(after);
	if (compressedAfter.isEmpty())
		return failure(QStringLiteral("Could not compress the resulting LyX source for edit history."));
	QDir const dir(record.directory);
	manifest.insert(QStringLiteral("afterDigest"), afterDigest);
	manifest.insert(QStringLiteral("afterBytes"), double(after.size()));
	manifest.insert(QStringLiteral("finishedAt"), QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
	manifest.insert(QStringLiteral("state"), completeState);
	QJsonObject completed = summary(manifest);
	completed.insert(QStringLiteral("changes"), changes);
	QByteArray const diff = jsonBytes(completed);
	manifest.insert(QStringLiteral("diffDigest"), digest(diff));
	// Keep the prepared record and its recovery source until the snapshots,
	// timestamped diff, and completed manifest have all been read back.
	if (!writeVerified(dir.filePath(beforeName), compressedBefore, error)
	    || !writeVerified(dir.filePath(afterName), compressedAfter, error)
	    || !writeVerified(dir.filePath(diffName(manifest)), diff, error)
	    || !writeVerified(dir.filePath(manifestName), jsonBytes(manifest), error))
		return failure(error);

	QJsonObject response = result(manifest);
	if (!QFile::remove(dir.filePath(recoveryName)))
		response.insert(QStringLiteral("recoveryRetained"), true);
	if (!plannedAfterDigest.isEmpty() && !QFile::remove(dir.filePath(proposalName)))
		response.insert(QStringLiteral("recoveryRetained"), true);
	QFile::remove(dir.filePath(preparedName));
	return response;
}

QJsonObject LiveEditingHistory::list(QString const & documentPath)
{
	Storage const storage = storageFor(documentPath, false);
	if (!storage.error.isEmpty())
		return failure(storage.error);
	QList<QJsonObject> entries;
	QSet<QString> ids;
	for (QString const & root : storage.readRoots) {
		QDir const dir(root);
		for (QString const & id : dir.entryList(QDir::Dirs | QDir::NoDotAndDotDot)) {
			if (!validId(id))
				continue;
			Record const record = readRecord(root, id, storage.documentKey);
			if (!record.error.isEmpty())
				return failure(record.error);
			if (record.manifest.isEmpty())
				continue;
			if (ids.contains(id))
				return failure(QStringLiteral("Duplicate LyX edit history ID."));
			ids.insert(id);
			entries.append(summary(record.manifest));
		}
	}
	std::sort(entries.begin(), entries.end(), [](QJsonObject const & left, QJsonObject const & right) {
		QString const lhs = left.value(QStringLiteral("createdAt")).toString();
		QString const rhs = right.value(QStringLiteral("createdAt")).toString();
		if (lhs != rhs)
			return lhs > rhs;
		return left.value(QStringLiteral("id")).toString() > right.value(QStringLiteral("id")).toString();
	});
	QJsonArray resultEntries;
	for (QJsonObject const & entry : entries)
		resultEntries.append(entry);
	return {{QStringLiteral("ok"), true}, {QStringLiteral("entries"), resultEntries}};
}

QJsonObject LiveEditingHistory::get(QString const & documentPath, QString const & id)
{
	Record const record = findRecord(storageFor(documentPath, false), id);
	if (!record.error.isEmpty())
		return failure(record.error);
	if (record.manifest.isEmpty())
		return failure(QStringLiteral("This LyX edit history entry was not found."));
	QString error;
	QJsonArray const changes = recordChanges(record, error);
	if (!error.isEmpty())
		return failure(error);
	QJsonObject response = result(record.manifest);
	QJsonObject entry = response.value(QStringLiteral("entry")).toObject();
	entry.insert(QStringLiteral("changes"), changes);
	response.insert(QStringLiteral("entry"), entry);
	return response;
}

QJsonArray LiveEditingHistory::sourceChanges(QByteArray const & before, QByteArray const & after)
{
	QJsonArray changes;
	if (before == after)
		return changes;
	Lines const base = sourceLines(before);
	Lines const next = sourceLines(after);
	for (SourceHunk const & hunk : sourceHunks(base, next))
		changes.append(hunkSummary(base, next, hunk));
	return changes;
}

QJsonObject LiveEditingHistory::planRollback(QString const & documentPath, QString const & id,
	QByteArray const & current, QByteArray * replacement)
{
	if (replacement)
		replacement->clear();
	Record const record = findRecord(storageFor(documentPath, false), id);
	if (!record.error.isEmpty())
		return failure(record.error);
	if (record.manifest.isEmpty())
		return failure(QStringLiteral("This LyX edit history entry was not found."));
	if (record.manifest.value(QStringLiteral("state")).toString() != completeState)
		return failure(QStringLiteral("Only complete LyX revisions have a before and after state to roll back."));
	QString error;
	recordChanges(record, error);
	QByteArray before;
	QByteArray after;
	if (!error.isEmpty() || !readSnapshot(record, false, before, error) || !readSnapshot(record, true, after, error))
		return failure(error);
	QString const sourceHash = digest(current);
	QByteArray merged;
	if (current == before || before == after) {
		merged = current;
	} else if (current == after) {
		merged = before;
	} else {
		Lines const base = sourceLines(after);
		Lines const prior = sourceLines(before);
		Lines const live = sourceLines(current);
		auto const inverse = sourceHunks(base, prior);
		auto const later = sourceHunks(base, live);
		auto restore = inverse.cbegin();
		auto preserve = later.cbegin();
		size_t last = 0;
		merged.reserve(current.size());
		auto apply = [&](SourceHunk const & hunk, Lines const & changed) {
			appendLines(merged, base, {last, hunk.original.start});
			appendLines(merged, changed, hunk.changed);
			last = hunk.original.end;
		};
		while (restore != inverse.cend() && preserve != later.cend()) {
			if (precedes(restore->possible, preserve->possible)) {
				apply(*restore++, prior);
			} else if (precedes(preserve->possible, restore->possible)) {
				apply(*preserve++, live);
			} else {
				return {{QStringLiteral("ok"), false},
					{QStringLiteral("error"), QStringLiteral("rollback_conflict")},
					{QStringLiteral("message"), QStringLiteral("The revision and later live edits touch the same source region.")},
					{QStringLiteral("sourceHash"), sourceHash}, {QStringLiteral("revertsId"), id},
					{QStringLiteral("conflicts"), QJsonArray{QJsonObject{
						{QStringLiteral("inverse"), hunkSummary(base, prior, *restore)},
						{QStringLiteral("current"), hunkSummary(base, live, *preserve)}}}}};
			}
		}
		while (restore != inverse.cend())
			apply(*restore++, prior);
		while (preserve != later.cend())
			apply(*preserve++, live);
		appendLines(merged, base, {last, base.size()});
	}

	QJsonObject const result{{QStringLiteral("ok"), true}, {QStringLiteral("revertsId"), id},
		{QStringLiteral("sourceHash"), sourceHash}, {QStringLiteral("resultSourceHash"), digest(merged)},
		{QStringLiteral("noOp"), current == merged}, {QStringLiteral("changes"), sourceChanges(current, merged)}};
	if (replacement)
		*replacement = std::move(merged);
	return result;
}

bool LiveEditingHistory::loadBefore(QString const & documentPath, QString const & id,
	QByteArray * out, QString * error)
{
	return loadSnapshot(documentPath, id, false, out, error);
}

bool LiveEditingHistory::loadAfter(QString const & documentPath, QString const & id,
	QByteArray * out, QString * error)
{
	return loadSnapshot(documentPath, id, true, out, error);
}

} // namespace live_history
} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

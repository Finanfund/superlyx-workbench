#include <config.h>

#include "SuperLyxConflictModel.h"
#include "qt_helpers.h"

#include <QJsonArray>
#include <QJsonValue>
#include <QRegularExpression>

#include <algorithm>

namespace lyx {
namespace frontend {
namespace superlyx {
namespace {

QJsonValue member(QJsonObject const & object, QStringList const & names)
{
	for (QString const & name : names) {
		QJsonValue const value = object.value(name);
		if (!value.isNull() && !value.isUndefined())
			return value;
	}
	return QJsonValue();
}


QString extension(QString const & path)
{
	QString const name = path.section('/', -1);
	return name.contains('.') ? name.section('.', -1).toLower() : QString();
}


bool isMedia(QString const & path)
{
	static QStringList const formats = {"png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"};
	return formats.contains(extension(path));
}


bool textExtension(QString const & path, QString const & kind)
{
	static QStringList const local = {"tex", "ltx", "bib", "sty", "cls", "bst", "cfg", "def", "clo"};
	static QStringList const shared = {"csv", "json", "md", "txt", "yaml", "yml"};
	static QStringList const authority = {"bbx", "cbx", "xml", "svg", "eps", "asy", "gnuplot"};
	QString const suffix = extension(path);
	return local.contains(suffix)
		|| (kind != "local" && shared.contains(suffix))
		|| (kind == "authority" && authority.contains(suffix));
}


Evidence readEvidence(QJsonValue const & value, QJsonValue const & manifest = QJsonValue())
{
	Evidence result;
	QJsonObject const object = value.toObject();
	QJsonObject const details = manifest.toObject().isEmpty() ? object : manifest.toObject();
	bool const unavailable = object.value("unavailable").toBool();
	bool const missing = object.value("exists").isBool() && !object.value("exists").toBool();
	result.available = value.isString() || ((!object.isEmpty() || !details.isEmpty()) && (!missing || unavailable));
	result.previewable = result.available;
	QJsonValue const text = value.isString() ? value : member(object, {"content", "text"});
	if (text.isString() && !unavailable && !missing) {
		result.textAvailable = true;
		result.text = normalizeLines(text.toString());
		result.lineStarts.push_back(0);
		for (int offset = 0; offset < result.text.size(); ++offset)
			if (result.text[offset] == '\n')
				result.lineStarts.push_back(offset + 1);
	}
	QStringList info;
	if (!result.available)
		info << qt_("This version has no file at this path.");
	else {
		int const size = static_cast<int>(member(details, {"size", "byteLength"}).toDouble(-1));
		if (size >= 0)
			info << qt_("%L1 bytes").arg(size);
		QString const digest = member(details, {"digest", "sha256"}).toString();
		if (!digest.isEmpty())
			info << qt_("SHA-256 %1").arg(digest);
		if (!result.textAvailable && info.isEmpty())
			info << qt_("Binary or unavailable text evidence");
	}
	QString const message = object.value("message").toString();
	if (!message.isEmpty())
		info << message;
	result.description = info.join('\n');
	return result;
}


Range readRange(QJsonValue const & value)
{
	Range result;
	QJsonObject const object = value.toObject();
	result.firstLine = object.value("startLine").toInt();
	result.lastLine = std::max(result.firstLine, object.value("endLine").toInt());
	result.start = object.value("startOffset").toInt(-1);
	result.end = object.value("endOffset").toInt(-1);
	result.hasText = object.value("text").isString();
	result.text = normalizeLines(object.value("text").toString());
	return result;
}


QVector<Review> readReviews(QJsonArray const & values)
{
	QVector<Review> result;
	result.reserve(values.size());
	for (QJsonValue const & value : values) {
		QJsonObject const item = value.toObject();
		Review review;
		review.id = item.value("reviewId").toString();
		review.label = item.value("label").toString();
		review.reason = item.value("reason").toString();
		review.risk = item.value("riskLabel").toString();
		review.base = readRange(member(item, {"baseline", "base"}));
		review.local = readRange(member(item, {"original", "current", "local"}));
		review.incoming = readRange(member(item, {"roundTrip", "incoming", "candidate", "remote"}));
		review.draft = readRange(item.value("draft"));
		review.fixedPoint = item.value("scope").toString() == "fixed-point";
		result.push_back(review);
	}
	return result;
}


QStringList candidateDiagnostics(QJsonObject const & report, QJsonObject const & policy)
{
	QStringList result;
	QString const summary = report.value("summary").toString();
	if (!summary.isEmpty())
		result << summary;
	for (QJsonValue const & value : policy.value("blockers").toArray())
		result << value.toString();
	for (QJsonValue const & value : report.value("checks").toArray()) {
		QJsonObject const check = value.toObject();
		result << qt_("%1 (%2)").arg(member(check, {"label", "name"}).toString(),
			check.value("status").toString());
	}
	for (QString const & type : {QString("normalizations"), QString("warnings"), QString("destructiveWarnings")}) {
		for (QJsonValue const & value : report.value(type).toArray()) {
			QString const warning = value.isString()
				? value.toString() : member(value.toObject(), {"message", "code"}).toString();
			static QRegularExpression const noise("^(?:table\\[\\d+\\]:|Sorted:|Number of tags:)",
				QRegularExpression::CaseInsensitiveOption);
			if (!warning.isEmpty() && !noise.match(warning).hasMatch())
				result << warning;
		}
	}
	result.removeAll(QString());
	result.removeDuplicates();
	return result;
}


Choice readChoice(QString const & value)
{
	if (value == "keep-local" || value == "keep-current")
		return Choice::Local;
	if (value == "keep-remote" || value == "keep-candidate")
		return Choice::Incoming;
	if (value == "manual")
		return Choice::Manual;
	if (value == "delete")
		return Choice::Remove;
	return Choice::Unresolved;
}


QString writeChoice(Choice choice, QString const & local, QString const & incoming)
{
	switch (choice) {
	case Choice::Local: return local;
	case Choice::Incoming: return incoming;
	case Choice::Manual: return "manual";
	case Choice::Remove: return "delete";
	case Choice::Unresolved: return QString();
	}
	return QString();
}


ConflictFile readFile(QJsonObject const & item, QString const & kind)
{
	ConflictFile file;
	file.path = item.value("path").toString();
	bool const authority = kind == "authority";
	QJsonObject const text = item.value("text").toObject();
	file.base = readEvidence(member(text, {"baseline"}), item.value("baseline"));
	file.local = readEvidence(member(text, {"local"}), member(item, {authority ? "local" : "current"}));
	file.incoming = readEvidence(member(text, {"remote"}), member(item, {authority ? "remote" : "candidate"}));
	if (!authority) {
		file.base = readEvidence(item.value("baseline"));
		file.local = readEvidence(item.value("current"));
		file.incoming = readEvidence(item.value("candidate"));
	}
	file.baseLabel = qt_("Common baseline");
	file.localLabel = authority ? qt_("Local") : qt_("Current");
	file.incomingLabel = authority ? qt_("Overleaf") : qt_("Candidate");
	file.reviews = readReviews(item.value("reviewItems").toArray());
	file.hasDraft = item.value("mergeDraftText").isString();
	file.mergeDraft = normalizeLines(item.value("mergeDraftText").toString());
	file.autoMerged = item.value("autoMerged").toBool();
	file.decisionRequired = !file.autoMerged;
	file.canEdit = textExtension(file.path, kind) && (file.local.textAvailable || file.incoming.textAvailable);
	file.semanticUnits = item.value("reviewable").toBool(true) && file.canEdit && !file.reviews.isEmpty();
	file.canRemove = !file.semanticUnits;
	file.resource = isMedia(file.path) || (!file.local.textAvailable && !file.incoming.textAvailable);
	return file;
}


bool offsetRange(Range const & range, QString const & source)
{
	return range.start >= 0 && range.end >= range.start && range.end <= source.size()
		&& (!range.hasText || source.mid(range.start, range.end - range.start) == range.text);
}


QJsonObject reviewChoice(Review const & review, ConflictFile const & file, bool converting)
{
	QJsonObject result{{"reviewId", review.id},
		{"choice", writeChoice(review.choice, converting ? "original" : "keep-local",
			converting ? "roundtrip" : "keep-candidate")}};
	if (converting || review.choice == Choice::Manual)
		result["resolvedText"] = chosenText(file, &review);
	return result;
}

} // namespace


QString normalizeLines(QString text)
{
	return text.replace("\r\n", "\n").replace('\r', '\n');
}


Evidence const & evidence(ConflictFile const & file, Side side)
{
	switch (side) {
	case Side::Base: return file.base;
	case Side::Incoming: return file.incoming;
	case Side::Local: return file.local;
	}
	return file.local;
}


Range const & range(Review const & review, Side side)
{
	switch (side) {
	case Side::Base: return review.base;
	case Side::Incoming: return review.incoming;
	case Side::Local: return review.local;
	}
	return review.local;
}


QString chosenText(ConflictFile const & file, Review const * review)
{
	Choice const choice = review ? review->choice : file.choice;
	if (choice == Choice::Manual)
		return review ? review->manual : file.manual;
	if (choice == Choice::Incoming)
		return review ? review->incoming.text : file.incoming.text;
	if (choice == Choice::Remove)
		return QString();
	if (review)
		return review->draft.hasText ? review->draft.text : review->local.text;
	if (choice == Choice::Local)
		return file.local.text;
	return file.local.textAvailable ? file.local.text : file.incoming.text;
}


ConflictModel::ConflictModel(QJsonObject const & payload, QJsonObject const & metadata)
	: kind_(metadata.value("kind").toString("authority")), payload_(payload), metadata_(metadata)
{
	if (kind_ == "authority" || kind_ == "local") {
		bool const authority = kind_ == "authority";
		QJsonObject const tree = payload.value("treeMerge").toObject();
		QJsonObject const record = authority ? payload : payload.value("conflict").toObject();
		QString const status = record.value("status").toString().toLower();
		if (status != "open" && !(authority && status == "resolved"))
			blocker = qt_("This conflict is no longer active (%1). Refresh the project before continuing.")
				.arg(status.isEmpty() ? qt_("unknown state") : status);
		if (tree.value("currentChanged").toBool())
			blocker = qt_("Files changed after the conflict was recorded. Start synchronization again to review the latest versions.");
		QJsonArray entries = authority ? payload.value("conflicts").toArray() : tree.value("paths").toArray();
		bool const singleLocal = !authority && tree.isEmpty();
		if (singleLocal)
			entries.push_back(payload.value("canonicalReview"));
		for (QJsonValue const & entry : entries) {
			QJsonObject const item = entry.toObject();
			ConflictFile file = readFile(item, kind_);
			if (singleLocal) {
				if (file.path.isEmpty())
					file.path = record.value("paths").toArray().at(0).toString("main.lyx");
				file.localLabel = item.value("leftLabel").toString(file.localLabel);
				file.incomingLabel = item.value("rightLabel").toString(file.incomingLabel);
				file.leftResolution = item.value("leftResolution").toString("restore-baseline");
				file.rightResolution = item.value("rightResolution").toString("accept-candidate");
				file.canChooseLocal = !item.value("leftDisabled").toBool();
				file.canChooseIncoming = !item.value("rightDisabled").toBool();
				file.canEdit = item.value("reviewable").toBool() && file.local.textAvailable && file.incoming.textAvailable;
				file.semanticUnits = file.canEdit && !file.reviews.isEmpty();
				file.canRemove = false;
				if (!item.value("showBaseline").toBool(true))
					file.base = Evidence{};
			} else if (authority) {
				file.choice = readChoice(payload.value("decisions").toObject().value(file.path).toString());
				file.manual = normalizeLines(payload.value("manualText").toObject().value(file.path).toString());
				for (QJsonValue const & choice : item.value("reviewProof").toObject().value("decisions").toArray()) {
					QJsonObject const saved = choice.toObject();
					for (Review & review : file.reviews) {
						if (review.id != saved.value("reviewId").toString())
							continue;
						review.choice = readChoice(saved.value("choice").toString());
						review.manual = normalizeLines(saved.value("resolvedText").toString());
					}
				}
			} else if (record.value("kind").toString() == "lyx-to-local-transfer") {
				file.localLabel = qt_("Local Overleaf copy");
				file.incomingLabel = qt_("Latest LyX export");
			}
			if (!file.path.isEmpty())
				files.push_back(file);
		}
	} else {
		candidateReview = true;
		QJsonObject const workshop = payload.value("workshop").isObject() ? payload.value("workshop").toObject() : payload;
		candidate_ = member(payload, {"candidate"}).toObject();
		if (candidate_.isEmpty())
			candidate_ = workshop.value("candidate").toObject();
		QJsonObject const report = candidate_.value("report").toObject();
		QJsonObject policy = workshop.value("reviewPolicy").toObject();
		if (policy.isEmpty())
			policy = report.value("reviewPolicy").toObject();
		QJsonObject const proof = candidate_.value("metadata").toObject().value("syncMergeProof").toObject();
		QString const workflow = proof.value("workflow").toString();
		syncNormalization = proof.value("schemaVersion").toInt() == 1
			&& (workflow == "overleaf-to-lyx" || workflow == "bidirectional")
			&& proof.value("stage").toString() == "merged";
		QString const state = candidate_.value("state").toString();
		QVector<Review> const reviews = readReviews(workshop.value("reviewItems").toArray());
		bool const canChooseVersions = policy.value("canChooseVersions").toBool(false);
		revalidationOnly = (state == "blocked" || state == "review") && !canChooseVersions
			&& policy.value("canRevalidate").toBool(false) && !reviews.isEmpty()
			&& std::all_of(reviews.cbegin(), reviews.cend(), [](Review const & review) {
				return !review.id.isEmpty() && !review.fixedPoint && review.local.hasText && review.incoming.hasText;
			});
		if (state != "ready" && state != "ready-with-notes" && state != "review" && state != "blocked")
			blocker = qt_("This conversion candidate is no longer active (%1).").arg(state);
		else if (policy.value("canChooseVersions").isBool() && !canChooseVersions && !revalidationOnly)
			blocker = qt_("The conversion did not pass its safety checks. The candidate cannot be used.");
		else if (state == "blocked" && !canChooseVersions && !revalidationOnly)
			blocker = qt_("The conversion candidate is blocked.");
		diagnostics = candidateDiagnostics(report, policy);
		updatePreview = workshop.value("updatePreview").toObject();
		QJsonObject const documents = workshop.value("documents").toObject();
		ConflictFile conversion;
		conversion.path = report.value("mainTexPath").toString("main.tex");
		conversion.local = readEvidence(documents.value("original"));
		conversion.incoming = readEvidence(documents.value("roundTrip"));
		conversion.fixedPoint = readEvidence(documents.value("fixedPoint"));
		conversion.localLabel = syncNormalization ? qt_("Merged TeX") : qt_("Original TeX");
		conversion.incomingLabel = qt_("LyX round-trip TeX");
		conversion.reviews = reviews;
		conversion.conversionDiagnostics = readReviews(workshop.value("diagnosticItems").toArray());
		conversion.canEdit = true;
		conversion.semanticUnits = !conversion.reviews.isEmpty();
		conversion.decisionRequired = conversion.semanticUnits;
		// Older services also returned requiresExplicitChoices=false for
		// unverified font-scope changes. Only preselect an audited rewrite.
		if (syncNormalization && !revalidationOnly && blocker.isEmpty()
			&& policy.value("safeToDefault").toBool(false)
			&& policy.value("requiresExplicitChoices").isBool()
			&& !policy.value("requiresExplicitChoices").toBool()) {
			for (Review & review : conversion.reviews) {
				review.choice = Choice::Incoming;
				review.defaulted = true;
			}
		}
		files.push_back(conversion);
		if ((!conversion.local.textAvailable || !conversion.incoming.textAvailable) && blocker.isEmpty())
			blocker = qt_("The frozen conversion sources are unavailable.");
		canonicalReview_ = workshop.value("canonicalReview").toObject();
		if (!syncNormalization && !canonicalReview_.value("reviewItems").toArray().isEmpty()) {
			ConflictFile canonical = readFile(canonicalReview_, kind_);
			canonical.path = qt_("Canonical LyX changes");
			canonical.localLabel = qt_("Current LyX export");
			canonical.incomingLabel = qt_("LyX candidate");
			canonical.resource = canonical.canonical = canonical.semanticUnits = true;
			canonical.canChooseLocal = canonical.canEdit = canonical.canRemove = false;
			files.push_back(canonical);
		}
		for (QJsonValue const & value : workshop.value("resourceConflicts").toArray()) {
			ConflictFile resource = readFile(value.toObject(), kind_);
			resource.resource = true;
			resource.semanticUnits = resource.canRemove = false;
			if (syncNormalization) {
				resource.decisionRequired = false;
				if (blocker.isEmpty())
					blocker = qt_("A resource changed after the file review. Start synchronization again to review the latest files.");
			}
			resource.localLabel = qt_("Current LyX resource");
			resource.incomingLabel = qt_("Candidate resource");
			// Candidate resource choices persist only while their immutable evidence matches.
			QJsonObject const retained = metadata.value("resourceEvidence").toObject().value(resource.path).toObject();
			if (retained.value("source") == value) {
				resource.choice = readChoice(retained.value("choice").toString());
				resource.manual = retained.value("manual").toString();
			}
			files.push_back(resource);
		}
		if (!conversion.decisionRequired && state != "ready" && state != "ready-with-notes"
			&& blocker.isEmpty())
			blocker = qt_("The conversion candidate is not ready to adopt.");
		if (!blocker.isEmpty()) {
			ConflictFile & entry = files.front();
			entry.decisionRequired = false;
		}
	}
	if (files.isEmpty() && blocker.isEmpty())
		blocker = qt_("There is no conflict evidence to review.");
}


bool ConflictModel::ready() const
{
	if (!blocker.isEmpty() || pending() || files.isEmpty())
		return false;
	for (ConflictFile const & file : files) {
		if (!file.semanticUnits || file.canonical)
			continue;
		bool valid = false;
		draft(file, false, &valid);
		if (!valid)
			return false;
	}
	return true;
}


int ConflictModel::pending() const
{
	int count = 0;
	for (ConflictFile const & file : files)
		count += pending(file);
	return count;
}


int ConflictModel::pending(ConflictFile const & file) const
{
	if (!file.decisionRequired)
		return 0;
	if (!file.semanticUnits)
		return file.choice == Choice::Unresolved;
	return static_cast<int>(std::count_if(file.reviews.cbegin(), file.reviews.cend(),
		[](Review const & review) { return review.choice == Choice::Unresolved; }));
}


QString ConflictModel::draft(ConflictFile const & file, bool showPending, bool * ok) const
{
	if (ok)
		*ok = true;
	QString const placeholder = qt_("[Unresolved conflict]");
	if (file.autoMerged)
		return file.mergeDraft;
	if (!file.semanticUnits) {
		if (file.decisionRequired && file.choice == Choice::Unresolved && showPending)
			return placeholder;
		if (candidateReview && !file.resource)
			return file.incoming.text;
		return chosenText(file);
	}
	bool const converting = candidateReview && !file.resource;
	if (converting) {
		Choice uniform = Choice::Unresolved;
		bool mixed = false;
		for (Review const & review : file.reviews) {
			if (review.fixedPoint)
				continue;
			if (review.choice == Choice::Unresolved || review.choice == Choice::Manual) {
				mixed = true;
				break;
			}
			if (uniform != Choice::Unresolved && uniform != review.choice) {
				mixed = true;
				break;
			}
			uniform = review.choice;
		}
		if (!mixed && (!showPending || pending(file) == 0))
			return uniform == Choice::Incoming ? file.incoming.text : file.local.text;
	}

	QString const source = file.hasDraft ? file.mergeDraft : file.local.text;
	struct Replacement {
		Range const * region;
		Review const * review;
	};
	QVector<Replacement> edits;
	for (Review const & review : file.reviews) {
		if (converting && review.fixedPoint)
			continue;
		Range const & region = file.hasDraft && review.draft.start >= 0 ? review.draft : review.local;
		if (!offsetRange(region, source)) {
			if (ok)
				*ok = false;
			return source;
		}
		edits.push_back({&region, &review});
	}
	std::stable_sort(edits.begin(), edits.end(), [](Replacement const & left, Replacement const & right) {
		return left.region->start < right.region->start
			|| (left.region->start == right.region->start && left.region->end < right.region->end);
	});
	int cursor = 0;
	QString result;
	for (Replacement const & edit : edits) {
		if (edit.region->start < cursor) {
			if (ok)
				*ok = false;
			return source;
		}
		result += source.mid(cursor, edit.region->start - cursor);
		if (edit.review->choice == Choice::Unresolved && showPending)
			result += placeholder + (edit.region->text.endsWith('\n') ? "\n" : "");
		else
			result += chosenText(file, edit.review);
		cursor = edit.region->end;
	}
	result += source.mid(cursor);
	return result;
}


QString ConflictModel::evidenceSide(Side side) const
{
	if (side == Side::Base)
		return "baseline";
	if (side == Side::Local)
		return kind_ == "authority" ? "local" : "current";
	return kind_ == "authority" ? "remote" : "candidate";
}


QJsonObject ConflictModel::submission() const
{
	if (!ready())
		return {};
	if (kind_ == "authority")
		return authoritySubmission();
	if (kind_ == "local")
		return localSubmission();
	return candidateSubmission();
}


QJsonObject ConflictModel::authoritySubmission() const
{
	QJsonArray paths;
	for (ConflictFile const & file : files) {
		QJsonObject decision{{"path", file.path}};
		if (file.autoMerged || file.semanticUnits) {
			decision["choice"] = "manual";
			decision["content"] = draft(file, false);
			if (file.hasDraft && (extension(file.path) == "tex" || extension(file.path) == "ltx")) {
				QJsonArray reviews;
				for (Review const & review : file.reviews)
					reviews.push_back(reviewChoice(review, file, false));
				decision["reviewDecisions"] = reviews;
			}
		} else {
			decision["choice"] = writeChoice(file.choice, "keep-local", "keep-remote");
			if (file.choice == Choice::Manual)
				decision["content"] = file.manual;
		}
		paths.push_back(decision);
	}
	return {{"pathResolutions", paths}};
}


QJsonObject ConflictModel::localSubmission() const
{
	QJsonObject const tree = payload_.value("treeMerge").toObject();
	if (tree.isEmpty()) {
		ConflictFile const & file = files.front();
		QJsonObject result{{"expectedCurrentDigest", payload_.value("conflict").toObject().value("currentDigest")},
			{"rebuild", false}};
		Choice choice = file.choice;
		QString const merged = draft(file, false);
		if (file.semanticUnits) {
			choice = Choice::Manual;
			auto const allChoose = [&file](Choice side) {
				return std::all_of(file.reviews.cbegin(), file.reviews.cend(),
					[side](Review const & review) { return review.choice == side; });
			};
			if (file.canChooseLocal && merged == file.local.text && allChoose(Choice::Local))
				choice = Choice::Local;
			else if (file.canChooseIncoming && merged == file.incoming.text && allChoose(Choice::Incoming))
				choice = Choice::Incoming;
		}
		result["resolution"] = choice == Choice::Local ? file.leftResolution
			: choice == Choice::Incoming ? file.rightResolution : QString("manual-merge");
		if (choice == Choice::Manual)
			result["manualContent"] = merged;
		return result;
	}
	QJsonObject decisions;
	QJsonObject manualText;
	QJsonArray reviews;
	for (ConflictFile const & file : files) {
		if (file.autoMerged) {
			decisions[file.path] = "manual";
			manualText[file.path] = file.mergeDraft;
		} else if (file.semanticUnits) {
			decisions[file.path] = "review-items";
			for (Review const & review : file.reviews) {
				QJsonObject decision = reviewChoice(review, file, false);
				decision["path"] = file.path;
				reviews.push_back(decision);
			}
		} else {
			decisions[file.path] = writeChoice(file.choice, "keep-local", "keep-candidate");
			if (file.choice == Choice::Manual)
				manualText[file.path] = file.manual;
		}
	}
	return {{"resolution", "merge-tree"}, {"expectedCurrentDigest", tree.value("currentDigest")},
		{"decisions", decisions}, {"manualText", manualText}, {"reviewDecisions", reviews}};
}


QJsonObject ConflictModel::candidateSubmission() const
{
	ConflictFile const & conversion = files.front();
	QJsonObject resources;
	QJsonObject resourceManual;
	QJsonObject retained;
	QJsonArray canonical;
	QJsonObject const workshop = payload_.value("workshop").isObject() ? payload_.value("workshop").toObject() : payload_;
	for (ConflictFile const & file : files) {
		if (file.canonical) {
			for (Review const & review : file.reviews)
				canonical.push_back(QJsonObject{{"reviewId", review.id}, {"choice", "keep-candidate"}});
		} else if (file.resource) {
			QString const choice = writeChoice(file.choice, "keep-current", "keep-candidate");
			resources[file.path] = choice;
			if (file.choice == Choice::Manual)
				resourceManual[file.path] = file.manual;
			for (QJsonValue const & value : workshop.value("resourceConflicts").toArray()) {
				if (value.toObject().value("path").toString() == file.path)
					retained[file.path] = QJsonObject{{"source", value}, {"choice", choice}, {"manual", file.manual}};
			}
		}
	}
	QJsonObject body;
	if (!conversion.reviews.isEmpty()) {
		QJsonArray reviews;
		for (Review const & review : conversion.reviews) {
			QJsonObject decision = reviewChoice(review, conversion, true);
			if (!syncNormalization)
				decision["startLine"] = std::max(1, review.local.firstLine);
			reviews.push_back(decision);
		}
		body["reviewedTex"] = draft(conversion, false);
		body["expectedCandidateDigest"] = candidate_.value("candidateDigest");
		body["reviewDecisions"] = reviews;
	}
	if (syncNormalization && !revalidationOnly) {
		body["confirmed"] = true;
		return {{"action", "complete-sync"}, {"body", body}};
	}
	if (!conversion.reviews.isEmpty())
		return {{"action", "review"}, {"body", body}, {"resourceEvidence", retained}};
	body = {{"expectedCanonicalDigest", metadata_.value("canonicalDigest")}, {"confirmed", true}, {"rebuild", false},
		{"resourceDecisions", resources}, {"resourceManualText", resourceManual},
		{"canonicalReviewDecisions", canonical}};
	if (canonicalReview_.contains("digest"))
		body["canonicalReviewDigest"] = canonicalReview_.value("digest");
	return {{"action", "adopt"}, {"body", body}};
}

} // namespace superlyx
} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

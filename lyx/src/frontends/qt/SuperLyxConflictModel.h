// -*- C++ -*-

#ifndef SUPERLYXCONFLICTMODEL_H
#define SUPERLYXCONFLICTMODEL_H

#include <QJsonObject>
#include <QStringList>
#include <QVector>

namespace lyx {
namespace frontend {
namespace superlyx {

enum class Side { Base, Local, Incoming };
enum class Choice { Unresolved, Local, Incoming, Manual, Remove };

struct Evidence {
	bool available = false;
	bool textAvailable = false;
	bool previewable = false;
	QString text;
	QString description;
	QVector<int> lineStarts;
};

struct Range {
	int firstLine = 0;
	int lastLine = 0;
	int start = -1;
	int end = -1;
	QString text;
	bool hasText = false;
};

struct Review {
	QString id;
	QString label;
	QString reason;
	QString risk;
	Range base;
	Range local;
	Range incoming;
	Range draft;
	bool fixedPoint = false;
	Choice choice = Choice::Unresolved;
	QString manual;
	bool defaulted = false;
};

struct ConflictFile {
	QString path;
	QString baseLabel;
	QString localLabel;
	QString incomingLabel;
	Evidence base;
	Evidence local;
	Evidence incoming;
	Evidence fixedPoint;
	QVector<Review> reviews;
	QVector<Review> conversionDiagnostics;
	QString mergeDraft;
	QString leftResolution;
	QString rightResolution;
	bool hasDraft = false;
	bool autoMerged = false;
	bool resource = false;
	bool canonical = false;
	bool semanticUnits = false;
	bool decisionRequired = true;
	bool canChooseLocal = true;
	bool canChooseIncoming = true;
	bool canEdit = false;
	bool canRemove = false;
	Choice choice = Choice::Unresolved;
	QString manual;
};

class ConflictModel {
public:
	ConflictModel(QJsonObject const & payload, QJsonObject const & metadata);

	bool ready() const;
	int pending() const;
	int pending(ConflictFile const &) const;
	QString draft(ConflictFile const &, bool showPending, bool * ok = nullptr) const;
	QJsonObject submission() const;
	QString evidenceSide(Side side) const;

	QVector<ConflictFile> files;
	QString blocker;
	QStringList diagnostics;
	QJsonObject updatePreview;
	bool candidateReview = false;
	bool syncNormalization = false;
	bool revalidationOnly = false;

private:
	QJsonObject localSubmission() const;
	QJsonObject candidateSubmission() const;
	QJsonObject authoritySubmission() const;

	QString kind_;
	QJsonObject payload_;
	QJsonObject metadata_;
	QJsonObject candidate_;
	QJsonObject canonicalReview_;
};

QString normalizeLines(QString text);
Evidence const & evidence(ConflictFile const &, Side);
Range const & range(Review const &, Side);
QString chosenText(ConflictFile const &, Review const * = nullptr);

} // namespace superlyx
} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

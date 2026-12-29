#pragma once

#include "PdfFormulaSelection.h"

#include <QCache>
#include <QPdfSelection>
#include <QPointer>

#include <compare>
#include <functional>
#include <optional>
#include <tuple>

namespace lyx::frontend {

class PdfPreviewRenderer;

class PdfTextSelection {
public:
	struct Hit {
		int page = -1;
		qsizetype region = 0;
		qreal edge = 0;
		QPointF probe;
		QPointF point;
		std::optional<pdfreader::PdfFormula> formula;
		auto order() const { return std::tie(page, region, edge); }
	};

	explicit PdfTextSelection(QPointer<QPdfDocument> const & document) : document_(document) {}
	void resetDocument();
	void clear();
	void queueFormulaAnalysis(PdfPreviewRenderer & renderer, int currentPage,
		QList<int> const & visiblePages, std::function<void(int)> const & ready);

	Hit hitAt(int page, QPointF point, bool starting);
	QList<QPolygonF> dragBoundsOnPage(int page, Hit const & a, Hit const & b);
	QList<QPolygonF> boundsOnPage(int page, Hit const & anchor, Hit const & cursor);
	void commitDrag(Hit const & anchor, Hit const & cursor);
	bool selectWordOrFormula(int page, QPointF point);

	bool hasSelection() const { return first_.page >= 0 && first_ != last_; }
	int firstPage() const { return first_.page; }
	int lastPage() const { return last_.page; }
	QPdfSelection const * selectionOnPage(int page);
	QList<QPolygonF> groupedBounds(int page, QPdfSelection const & selection);

private:
	struct Position {
		int page = -1;
		int index = 0;
		auto operator<=>(Position const &) const = default;
	};
	struct PageText {
		QPdfSelection all;
		QList<QRectF> regions;
		std::optional<QPdfSelection> lastGlyph;
		bool checkedLastGlyph = false;
	};
	struct PageFormulas {
		QList<pdfreader::PdfFormula> items;
		bool ready = false;
	};

	PageText & pageText(int page);
	Position textPositionAt(Hit const & hit);
	std::optional<pdfreader::PdfFormula> resolveFormula(Hit const & hit, Position position);
	Hit expandedDragHit(Hit hit, bool first);
	void setRange(Position first, Position last);

	QPointer<QPdfDocument> const & document_;
	QCache<int, PageText> textCache_{8};
	QCache<int, PageFormulas> formulaCache_{8};
	Position first_;
	Position last_;
	std::optional<QPdfSelection> firstPageSelection_;
	std::optional<QPdfSelection> lastPageSelection_;
};

} // namespace lyx::frontend

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

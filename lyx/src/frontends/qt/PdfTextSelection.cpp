#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include "PdfTextSelection.h"

#include "PdfPreviewRenderer.h"

#include <algorithm>
#include <array>
#include <limits>
#include <memory>
#include <utility>

namespace lyx::frontend {

using pdfreader::PdfFormula;
using pdfreader::PdfFormulaAnalysis;

namespace {

void replaceWithFormulaBounds(QList<QPolygonF> &polygons, const QRectF &formula)
{
    QList<QPolygonF> merged;
    merged.reserve(polygons.size() + 1);
    for (const auto &polygon : std::as_const(polygons)) {
        const QRectF bounds = polygon.boundingRect();
        if (!bounds.isValid() && formula.contains(bounds.center()))
            continue;
        const QRectF overlap = bounds.intersected(formula);
        if (overlap.isEmpty()) {
            merged.append(polygon);
            continue;
        }
        const auto add = [&merged](QPointF first, QPointF last) {
            const QRectF remainder(first, last);
            if (remainder.isValid())
                merged.append(QPolygonF(remainder));
        };
        add(bounds.topLeft(), {bounds.right(), overlap.top()});
        add({bounds.left(), overlap.bottom()}, bounds.bottomRight());
        add({bounds.left(), overlap.top()}, overlap.bottomLeft());
        add(overlap.topRight(), {bounds.right(), overlap.bottom()});
    }
    merged.append(QPolygonF(formula));
    polygons = std::move(merged);
}

} // namespace

void PdfTextSelection::resetDocument()
{
    textCache_.clear();
    formulaCache_.clear();
    clear();
}

void PdfTextSelection::clear()
{
    first_ = {};
    last_ = {};
    firstPageSelection_.reset();
    lastPageSelection_.reset();
}

PdfTextSelection::PageText &PdfTextSelection::pageText(int page)
{
    if (PageText *cached = textCache_.object(page))
        return *cached;
    auto *text = new PageText{document_->getAllText(page)};
    if (!text->all.text().trimmed().isEmpty()) {
        const auto bounds = text->all.bounds();
        text->regions.reserve(bounds.size());
        for (const QPolygonF &polygon : bounds) {
            const QRectF rect = polygon.boundingRect();
            if (rect.isValid())
                text->regions.append(rect);
        }
    }
    textCache_.insert(page, text);
    return *text;
}

void PdfTextSelection::queueFormulaAnalysis(PdfPreviewRenderer &renderer, int currentPage,
                                           const QList<int> &visiblePages, const std::function<void(int)> &ready)
{
    if (!document_ || renderer.hasPageAnalysis())
        return;
    constexpr std::array neighbors{0, 1, -1, 2, -2, 3, -3};
    for (int offset : neighbors) {
        const int page = currentPage + offset;
        if (!visiblePages.contains(page))
            continue;
        const auto *cached = formulaCache_.object(page);
        if (cached && cached->ready)
            continue;
        const auto analysis = std::make_shared<PdfFormulaAnalysis>(page);
        renderer.analyzePage(page, [analysis](QPdfDocument &document) { return analysis->step(document); },
            [this, analysis, page, ready] {
                formulaCache_.insert(page, new PageFormulas{analysis->result(), true});
                ready(page);
            });
        break;
    }
}

PdfTextSelection::Hit PdfTextSelection::hitAt(int page, QPointF point, bool starting)
{
    if (!document_ || page < 0 || page >= document_->pageCount())
        return {};
    const auto &regions = pageText(page).regions;
    Hit hit;
    qreal distance = std::numeric_limits<qreal>::max();
    for (qsizetype index = 0; index < regions.size(); ++index) {
        const QRectF &rect = regions[index];
        const QPointF nearest(qBound(rect.left(), point.x(), rect.right()),
                              qBound(rect.top(), point.y(), rect.bottom()));
        const QPointF delta = point - nearest;
        const qreal candidate = QPointF::dotProduct(delta, delta);
        if (candidate < distance) {
            distance = candidate;
            const qreal inset = qMin(0.5, rect.width() / 2);
            const QPointF probe = candidate == 0 ? point : QPointF(
                qBound(rect.left() + inset, point.x(), rect.right() - inset), rect.center().y());
            hit = {page, index, nearest.x(), probe, point};
            if (candidate == 0)
                break;
        }
    }
    if (const auto *formulas = formulaCache_.object(page)) {
        for (const auto &formula : formulas->items) {
            if (formula.bounds.contains(point)) {
                hit.page = page;
                hit.point = point;
                hit.formula = formula;
                break;
            }
        }
    }
    return starting && distance > 25 && !hit.formula ? Hit{} : hit;
}

PdfTextSelection::Position PdfTextSelection::textPositionAt(const Hit &hit)
{
    if (!document_ || hit.page < 0)
        return {};
    PageText &text = pageText(hit.page);
    if (!text.checkedLastGlyph) {
        text.checkedLastGlyph = true;
        for (int index = text.all.endIndex() - 1; index >= text.all.startIndex(); --index) {
            const QPdfSelection glyph = document_->getSelectionAtIndex(hit.page, index, 1);
            if (glyph.boundingRectangle().isValid() && !glyph.text().trimmed().isEmpty()) {
                text.lastGlyph = glyph;
                break;
            }
        }
    }
    if (!text.lastGlyph)
        return {};
    // Qt returns an empty range between two hits on the same glyph. Probing
    // to the last glyph gives the hit index even for single-character drags.
    const QRectF last = text.lastGlyph->boundingRectangle();
    int index = text.lastGlyph->startIndex();
    QRectF glyphBounds = last;
    if (!last.contains(hit.probe)) {
        const QPdfSelection range = document_->getSelection(hit.page, hit.probe, last.center());
        if (range.startIndex() < 0 || range.startIndex() > index)
            return {};
        index = range.startIndex();
        glyphBounds = document_->getSelectionAtIndex(hit.page, index, 1).boundingRectangle();
    }
    return {hit.page, index + (hit.probe.x() > glyphBounds.center().x() ? 1 : 0)};
}

std::optional<PdfFormula> PdfTextSelection::resolveFormula(const Hit &hit, Position position)
{
    if (hit.formula || position.page < 0)
        return hit.formula;
    auto *cached = formulaCache_.object(position.page);
    if (cached && cached->ready)
        return {};
    const auto formula = PdfFormulaAnalysis::around(*document_, position.page, pageText(position.page).all,
                                                     position.index, hit.point);
    if (formula) {
        if (!cached) {
            cached = new PageFormulas;
            formulaCache_.insert(position.page, cached);
        }
        if (std::ranges::none_of(cached->items, [&](const PdfFormula &old) { return old.first == formula->first; }))
            cached->items.append(*formula);
    }
    return formula;
}

PdfTextSelection::Hit PdfTextSelection::expandedDragHit(Hit hit, bool first)
{
    if (!hit.formula)
        return hit;
    const auto &regions = pageText(hit.page).regions;
    const QRectF glyphs = first ? hit.formula->firstGlyphs : hit.formula->lastGlyphs;
    for (qsizetype i = 0; i < regions.size(); ++i) {
        if (regions[i].contains(glyphs.center())) {
            hit.region = i;
            break;
        }
    }
    hit.edge = first ? glyphs.left() : glyphs.right();
    return hit;
}

void PdfTextSelection::commitDrag(const Hit &anchor, const Hit &cursor)
{
    const auto range = [this](const Hit &hit) -> std::pair<Position, Position> {
        const Position position = hit.formula ? Position{hit.page, hit.formula->first} : textPositionAt(hit);
        if (const auto formula = resolveFormula(hit, position))
            return {{hit.page, formula->first}, {hit.page, formula->last}};
        return {position, position};
    };
    if (!document_ || anchor.page < 0 || cursor.page < 0) {
        clear();
        return;
    }
    const auto [anchorFirst, anchorLast] = range(anchor);
    const auto [cursorFirst, cursorLast] = range(cursor);
    if (anchorFirst.page < 0 || cursorFirst.page < 0) {
        clear();
        return;
    }
    setRange(qMin(anchorFirst, cursorFirst), qMax(anchorLast, cursorLast));
}

bool PdfTextSelection::selectWordOrFormula(int page, QPointF point)
{
    const Hit hit = hitAt(page, point, true);
    const Position position = hit.formula ? Position{hit.page, hit.formula->first} : textPositionAt(hit);
    if (const auto formula = resolveFormula(hit, position)) {
        setRange({hit.page, formula->first}, {hit.page, formula->last});
        return true;
    }
    if (position.page < 0)
        return false;
    const PageText &text = pageText(position.page);
    const QString value = text.all.text();
    const int base = text.all.startIndex();
    int first = qMin(position.index - base, int(value.size()) - 1);
    const auto wordCharacter = [&value](int index) { return value[index].isLetterOrNumber() || value[index] == u'_'; };
    if (first > 0 && !wordCharacter(first) && wordCharacter(first - 1))
        --first;
    if (first < 0 || !wordCharacter(first))
        return false;
    int last = first + 1;
    while (first > 0 && wordCharacter(first - 1))
        --first;
    while (last < value.size() && wordCharacter(last))
        ++last;
    setRange({position.page, base + first}, {position.page, base + last});
    return true;
}

QList<QPolygonF> PdfTextSelection::dragBoundsOnPage(int page, const Hit &a, const Hit &b)
{
    const bool forward = a.order() <= b.order();
    const Hit &start = forward ? a : b;
    const Hit &finish = forward ? b : a;
    if (start.page < 0 || page < start.page || page > finish.page)
        return {};
    if (page == start.page && page == finish.page && start.formula && finish.formula
        && start.formula->first == finish.formula->first)
        return {QPolygonF(start.formula->bounds)};
    const Hit first = page == start.page ? expandedDragHit(start, true) : start;
    const Hit last = page == finish.page ? expandedDragHit(finish, false) : finish;

    // PDFium gives the regions in text order. Keep their full geometry and
    // clip the two ends to the pointer while the user is dragging.
    const auto &regions = pageText(page).regions;
    const qsizetype begin = page == first.page ? first.region : 0;
    const qsizetype end = page == last.page ? qMin(last.region + 1, regions.size()) : regions.size();
    QList<QPolygonF> result;
    result.reserve(qMax(qsizetype(0), end - begin));
    for (qsizetype index = begin; index < end; ++index) {
        QRectF rect = regions[index];
        if (page == first.page && index == first.region)
            rect.setLeft(first.edge);
        if (page == last.page && index == last.region)
            rect.setRight(last.edge);
        if (rect.isValid())
            result.append(QPolygonF(rect));
    }
    if (page == first.page && first.formula)
        replaceWithFormulaBounds(result, first.formula->bounds);
    if (page == last.page && last.formula)
        replaceWithFormulaBounds(result, last.formula->bounds);
    return result;
}

QList<QPolygonF> PdfTextSelection::boundsOnPage(int page, const Hit &anchor, const Hit &cursor)
{
    if (cursor.page >= 0)
        return dragBoundsOnPage(page, anchor, cursor);
    if (const auto *selection = selectionOnPage(page))
        return groupedBounds(page, *selection);
    return {};
}

QList<QPolygonF> PdfTextSelection::groupedBounds(int page, const QPdfSelection &selection)
{
    auto polygons = selection.bounds();
    if (const auto *formulas = formulaCache_.object(page)) {
        for (const auto &formula : formulas->items) {
            if (formula.first >= selection.startIndex() && formula.last <= selection.endIndex())
                replaceWithFormulaBounds(polygons, formula.bounds);
        }
    }
    return polygons;
}

const QPdfSelection *PdfTextSelection::selectionOnPage(int page)
{
    if (!document_ || page < 0 || page < first_.page || page > last_.page)
        return nullptr;
    if (page == first_.page)
        return firstPageSelection_ ? &*firstPageSelection_ : nullptr;
    if (page == last_.page)
        return lastPageSelection_ ? &*lastPageSelection_ : nullptr;
    return &pageText(page).all;
}

void PdfTextSelection::setRange(Position first, Position last)
{
    if (first == first_ && last == last_)
        return;
    first_ = first;
    last_ = last;
    firstPageSelection_.reset();
    lastPageSelection_.reset();
    if (first.page >= 0) {
        const int firstEnd = first.page == last.page ? last.index : pageText(first.page).all.endIndex();
        if (first.index < firstEnd)
            firstPageSelection_ = document_->getSelectionAtIndex(first.page, first.index, firstEnd - first.index);
        if (first.page != last.page && last.index > 0)
            lastPageSelection_ = document_->getSelectionAtIndex(last.page, 0, last.index);
    }
}

} // namespace lyx::frontend
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

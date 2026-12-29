#include "PdfCanvas.h"

#include "PdfAnnotations.h"
#include "PdfPreviewRenderer.h"

#include <QContextMenuEvent>
#include <QDesktopServices>
#include <QGestureEvent>
#include <QLineF>
#include <QMouseEvent>
#include <QPainter>
#include <QPdfDocument>
#include <QPdfLinkModel>
#include <QScrollBar>
#include <QUrl>
#include <QWheelEvent>
#include <QWindow>

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

namespace pdfreader {
namespace {

constexpr qreal margin = 30;
constexpr qreal endMargin = 17;
constexpr qreal rowGap = 20;
constexpr qreal pageGap = 5;
constexpr qreal minimumZoom = 0.05;
constexpr qreal maximumZoom = 8;

bool isWebLink(const QUrl &url)
{
    if (!url.isValid())
        return false;
    const QString scheme = url.scheme();
    return ((scheme == QStringLiteral("http") || scheme == QStringLiteral("https")) && !url.host().isEmpty())
        || (scheme == QStringLiteral("mailto") && !url.path().isEmpty());
}

bool linkContains(const QPdfLink &link, QPointF point)
{
    return std::ranges::any_of(link.rectangles(), [point](const QRectF &rectangle) {
        return rectangle.normalized().contains(point);
    });
}

QRectF firstAnnotationLine(const PdfAnnotation &annotation)
{
    const QRectF initial = annotation.polygons.first().boundingRect();
    QRectF line = initial;
    for (const QPolygonF &polygon : annotation.polygons) {
        const QRectF glyph = polygon.boundingRect();
        if (glyph.center().y() < initial.top() || glyph.center().y() > initial.bottom())
            break;
        line = line.united(glyph);
    }
    return line;
}

QRectF commentMarker(const PdfAnnotation &annotation, qreal width, qreal zoom)
{
    const QRectF line = firstAnnotationLine(annotation);
    const qreal size = 16 / zoom;
    const qreal x = std::clamp(line.right() + 3 / zoom, qreal(0), qMax(0.0, width - size));
    return {x, qMax(0.0, line.top() - 2 / zoom), size, size};
}

int scrollLimit(qreal length, int viewportLength)
{
    const qreal limit = std::numeric_limits<int>::max();
    return int(std::clamp(std::ceil(length) - viewportLength, qreal(0), limit));
}

} // namespace

PdfCanvas::PdfCanvas(QWidget *parent)
    : QAbstractScrollArea(parent), renderer_(std::make_unique<lyx::frontend::PdfPreviewRenderer>(
          lyx::frontend::PdfPreviewRenderer::DarkRasterPolicy::PreservePhotosAndPlots))
{
    setFrameShape(QFrame::NoFrame);
    setFocusPolicy(Qt::StrongFocus);
    viewport()->setAttribute(Qt::WA_OpaquePaintEvent);
    viewport()->setMouseTracking(true);
    viewport()->grabGesture(Qt::PinchGesture);
    verticalScrollBar()->setSingleStep(48);
    horizontalScrollBar()->setSingleStep(48);
    renderer_->setUpdateHandler([this] { viewport()->update(); });
    scrollClock_.start();
    scrollFallback_.setSingleShot(true);
    scrollFallback_.setTimerType(Qt::PreciseTimer);
    connect(&scrollFallback_, &QTimer::timeout, this, &PdfCanvas::commitScroll);
}

PdfCanvas::~PdfCanvas()
{
    renderer_->setUpdateHandler({});
    if (frameWindow_)
        frameWindow_->removeEventFilter(this);
}

int PdfCanvas::pageCount() const
{
    return int(pages_.size());
}

void PdfCanvas::setDocument(QPdfDocument *document, const QString &path, const QString &password)
{
    stopScroll();
    linkModel_.reset();
    linkCache_.clear();
    backHistory_.clear();
    forwardHistory_.clear();
    emit navigationHistoryChanged(false, false);
    document_ = document;
    renderer_->setSource(path, password);
    pages_.clear();
    selection_.resetDocument();
    clearSelection();
    currentPage_ = 0;
    if (document_) {
        pages_.reserve(document_->pageCount());
        for (int page = 0; page < document_->pageCount(); ++page) {
            QSizeF points = document_->pagePointSize(page);
            if (!points.isValid() || points.isEmpty())
                points = QSizeF(612, 792);
            pages_.append(PageGeometry{points});
        }
    }
    rebuildRows();
    fitted_ = true;
    adjustingGeometry_ = true;
    setVerticalScrollBarPolicy(pages_.isEmpty() ? Qt::ScrollBarAsNeeded : Qt::ScrollBarAlwaysOn);
    zoom_ = fittedZoom();
    refreshScrollRanges();
    horizontalScrollBar()->setValue(0);
    verticalScrollBar()->setValue(0);
    adjustingGeometry_ = false;
    emit zoomChanged(zoom_, fitted_);
    emit pageChanged(currentPage_);
    viewport()->update();
}

void PdfCanvas::closeDocumentSource()
{
    linkModel_.reset();
    renderer_->closeSource();
}

void PdfCanvas::reopenDocumentSource(QPdfDocument *document, const QString &path)
{
    document_ = document;
    renderer_->setSource(path);
    viewport()->update();
}

void PdfCanvas::setAnnotations(const QList<PdfAnnotation> *annotations)
{
    annotations_ = annotations;
    annotationsByPage_.clear();
    if (annotations_) {
        for (qsizetype index = 0; index < annotations_->size(); ++index)
            annotationsByPage_.insert((*annotations_)[index].page, index);
    }
    viewport()->update();
}

void PdfCanvas::setActiveAnnotation(const QString &id)
{
    activeAnnotation_ = id;
    viewport()->update();
}

void PdfCanvas::setDarkMode(bool dark)
{
    dark_ = dark;
    viewport()->update();
}

void PdfCanvas::setDarkPaperColor(const QColor &color)
{
    if (color.isValid() && renderer_->setDarkPaperColor(color.rgb()) && dark_)
        viewport()->update();
}

void PdfCanvas::setPagesPerRow(int count)
{
    count = qBound(1, count, maximumPagesPerRow);
    if (count == pagesPerRow_)
        return;
    if (pages_.isEmpty()) {
        pagesPerRow_ = count;
        emit pagesPerRowChanged(count);
        return;
    }

    stopScroll();
    const QRectF current = pageRect(currentPage_).translated(-scrollOffset());
    const QRectF visible = current.intersected(viewport()->rect());
    const QPointF anchor = visible.isEmpty() ? QRectF(viewport()->rect()).center() : visible.center();
    const QPointF point = ((visible.isEmpty() ? current.center() : anchor) - current.topLeft()) / zoom_;
    const qreal oldZoom = zoom_;
    adjustingGeometry_ = true;
    pagesPerRow_ = count;
    rebuildRows();
    if (fitted_)
        zoom_ = fittedZoom();
    refreshScrollRanges();
    setScrollOffset(pageRect(currentPage_).topLeft() + point * zoom_ - anchor);
    adjustingGeometry_ = false;
    viewport()->update();
    emit pagesPerRowChanged(count);
    if (!qFuzzyCompare(oldZoom, zoom_))
        emit zoomChanged(zoom_, fitted_);
    emit viewChanged();
}

void PdfCanvas::rebuildRows()
{
    rows_.clear();
    rowsHeight_ = 0;
    widestRows_.fill(0);
    for (int first = 0; first < pageCount();) {
        const int count = qMin(pagesPerRow_, pageCount() - first);
        RowGeometry row{{0, 0}, rowsHeight_, count};
        for (int page = first; page < first + count; ++page) {
            PageGeometry &geometry = pages_[page];
            geometry.widthBefore = row.points.width();
            row.points.rwidth() += geometry.points.width();
            row.points.rheight() = qMax(row.points.height(), geometry.points.height());
        }
        rowsHeight_ += row.points.height();
        widestRows_[count - 1] = qMax(widestRows_[count - 1], row.points.width());
        rows_.append(row);
        first += count;
    }
}

qreal PdfCanvas::rowTop(int row) const
{
    return endMargin + rows_[row].heightBefore * zoom_ + row * rowGap;
}

QRectF PdfCanvas::pageRect(int page) const
{
    const int row = page / pagesPerRow_;
    const RowGeometry &geometry = rows_[row];
    const qreal rowWidth = geometry.points.width() * zoom_ + (geometry.pageCount - 1) * pageGap;
    const qreal width = qMax(qreal(viewport()->width()), documentWidth_);
    const qreal left = (width - rowWidth) / 2 + pages_[page].widthBefore * zoom_ + (page % pagesPerRow_) * pageGap;
    return {{left, rowTop(row)}, pages_[page].points * zoom_};
}

int PdfCanvas::rowAtHeight(qreal documentY) const
{
    if (rows_.isEmpty())
        return -1;
    int low = 0;
    int high = int(rows_.size()) - 1;
    while (low < high) {
        const int row = low + (high - low) / 2;
        const qreal middleGap = rowTop(row) + rows_[row].points.height() * zoom_ + rowGap / 2;
        if (documentY < middleGap)
            high = row;
        else
            low = row + 1;
    }
    return low;
}

QList<int> PdfCanvas::pagesIntersecting(const QRectF &bounds) const
{
    QList<int> pages;
    if (rows_.isEmpty())
        return pages;
    const int first = rowAtHeight(bounds.top()) * pagesPerRow_;
    const int lastRow = rowAtHeight(bounds.bottom());
    const int end = lastRow * pagesPerRow_ + rows_[lastRow].pageCount;
    for (int page = first; page < end; ++page) {
        if (pageRect(page).intersects(bounds))
            pages.append(page);
    }
    return pages;
}

QPointF PdfCanvas::scrollOffset() const
{
    return {qreal(horizontalScrollBar()->value()), qreal(verticalScrollBar()->value())};
}

void PdfCanvas::setScrollOffset(QPointF offset)
{
    horizontalScrollBar()->setValue(qRound(qBound(0.0, offset.x(), qreal(horizontalScrollBar()->maximum()))));
    verticalScrollBar()->setValue(qRound(qBound(0.0, offset.y(), qreal(verticalScrollBar()->maximum()))));
}

PdfCanvas::Location PdfCanvas::locationAt(QPointF position, bool nearest) const
{
    const QPointF documentPosition = position + scrollOffset();
    const int row = rowAtHeight(documentPosition.y());
    if (row < 0)
        return {};
    Location result;
    qreal bestDistance = std::numeric_limits<qreal>::max();
    const int first = row * pagesPerRow_;
    for (int page = first; page < first + rows_[row].pageCount; ++page) {
        const QRectF rect = pageRect(page);
        const Location candidate{page, (documentPosition - rect.topLeft()) / zoom_};
        if (rect.contains(documentPosition))
            return candidate;
        if (nearest) {
            const qreal dx = documentPosition.x() - qBound(rect.left(), documentPosition.x(), rect.right());
            const qreal dy = documentPosition.y() - qBound(rect.top(), documentPosition.y(), rect.bottom());
            const qreal distance = dx * dx + dy * dy;
            if (distance < bestDistance) {
                bestDistance = distance;
                result = candidate;
            }
        }
    }
    return result;
}

void PdfCanvas::refreshScrollRanges()
{
    const qreal contentHeight = rows_.isEmpty() ? 0
        : rowsHeight_ * zoom_ + (rows_.size() - 1) * rowGap + endMargin * 2;
    documentWidth_ = margin * 2;
    for (int gutters = 0; gutters < pagesPerRow_; ++gutters) {
        if (widestRows_[gutters] > 0)
            documentWidth_ = qMax(documentWidth_, widestRows_[gutters] * zoom_ + gutters * pageGap + margin * 2);
    }
    verticalScrollBar()->setPageStep(viewport()->height());
    horizontalScrollBar()->setPageStep(viewport()->width());
    verticalScrollBar()->setRange(0, scrollLimit(contentHeight, viewport()->height()));
    horizontalScrollBar()->setRange(0, scrollLimit(documentWidth_, viewport()->width()));
}

void PdfCanvas::refreshCurrentPage()
{
    const QPointF center(viewport()->width() / 2.0, viewport()->height() / 2.0);
    const QPointF offset = scrollOffset();
    const int row = rowAtHeight(center.y() + offset.y());
    if (row < 0)
        return;
    const int first = row * pagesPerRow_;
    if (pagesPerRow_ == 1) {
        setCurrentPage(first);
        return;
    }
    const QRectF visible = QRectF(viewport()->rect()).translated(offset);
    const QRectF current = pageRect(currentPage_);
    const auto fitsHorizontally = [&visible](const QRectF &rect) {
        return rect.left() >= visible.left() && rect.right() <= visible.right();
    };
    if (currentPage_ / pagesPerRow_ == row && current.intersects(visible) && fitsHorizontally(current))
        return;
    const QRectF firstPage = pageRect(first);
    const QRectF lastPage = pageRect(first + rows_[row].pageCount - 1);
    if (fitsHorizontally(firstPage.united(lastPage))) {
        for (int page = first; page < first + rows_[row].pageCount; ++page) {
            if (pageRect(page).intersects(visible)) {
                setCurrentPage(page);
                return;
            }
        }
    }
    setCurrentPage(locationAt(center, true).page);
}

void PdfCanvas::setCurrentPage(int page)
{
    if (page >= 0 && page != currentPage_) {
        currentPage_ = page;
        emit pageChanged(page);
    }
}

qreal PdfCanvas::fittedZoom() const
{
    if (rows_.isEmpty())
        return 1;
    const qreal available = maximumViewportSize().width() - 2 * margin;
    qreal zoom = maximumZoom;
    for (int gutters = 0; gutters < pagesPerRow_; ++gutters) {
        if (widestRows_[gutters] > 0)
            zoom = qMin(zoom, (available - gutters * pageGap) / widestRows_[gutters]);
    }
    return qMax(minimumZoom, zoom);
}

void PdfCanvas::applyZoom(qreal requested, bool fitted, QPointF anchor)
{
    if (adjustingGeometry_ || pages_.isEmpty())
        return;
    stopScroll();
    const Location location = locationAt(anchor, true);
    const qreal oldZoom = zoom_;
    const bool wasFitted = fitted_;
    fitted_ = fitted;
    adjustingGeometry_ = true;
    setVerticalScrollBarPolicy(fitted ? Qt::ScrollBarAlwaysOn : Qt::ScrollBarAsNeeded);
    zoom_ = fitted ? fittedZoom() : qBound(minimumZoom, requested, maximumZoom);
    refreshScrollRanges();
    if (location.page >= 0 && !qFuzzyCompare(oldZoom, zoom_))
        setScrollOffset(pageRect(location.page).topLeft() + location.point * zoom_ - anchor);
    adjustingGeometry_ = false;
    refreshCurrentPage();
    viewport()->update();
    if (wasFitted != fitted_ || !qFuzzyCompare(oldZoom, zoom_))
        emit zoomChanged(zoom_, fitted_);
    emit viewChanged();
}

void PdfCanvas::setZoom(qreal zoom)
{
    applyZoom(zoom, false, QRectF(viewport()->rect()).center());
}

void PdfCanvas::zoomByWheel(qreal steps, QPointF anchor)
{
    if (!qFuzzyIsNull(steps))
        applyZoom(zoom_ * std::pow(1.12, steps), false, anchor);
}

void PdfCanvas::fitWidth()
{
    applyZoom(zoom_, true, QRectF(viewport()->rect()).center());
}

void PdfCanvas::resizeEvent(QResizeEvent *event)
{
    QAbstractScrollArea::resizeEvent(event);
    if (adjustingGeometry_)
        return;
    if (fitted_ && !pages_.isEmpty()) {
        fitWidth();
    } else {
        adjustingGeometry_ = true;
        refreshScrollRanges();
        adjustingGeometry_ = false;
        refreshCurrentPage();
        emit viewChanged();
    }
}

void PdfCanvas::scrollContentsBy(int, int)
{
    if (!adjustingGeometry_) {
        refreshCurrentPage();
        emit viewChanged();
    }
    viewport()->update();
}

void PdfCanvas::goToPage(int page)
{
    if (page < 0 || page >= pageCount())
        return;
    stopScroll();
    const QRectF rect = pageRect(page);
    const QPointF oldOffset = scrollOffset();
    QPointF offset(oldOffset.x(), rect.top() - rowGap / 2);
    if (pagesPerRow_ > 1) {
        const QRectF visible = QRectF(viewport()->rect()).translated(oldOffset);
        if (page != currentPage_ && page / pagesPerRow_ == currentPage_ / pagesPerRow_
                && rect.bottom() > visible.top() && rect.top() < visible.bottom())
            offset.setY(oldOffset.y());
        if (rect.left() < visible.left() || rect.right() > visible.right()) {
            offset.setX(rect.width() > visible.width()
                ? rect.left() - margin : rect.center().x() - visible.width() / 2);
        }
    }
    adjustingGeometry_ = true;
    setScrollOffset(offset);
    adjustingGeometry_ = false;
    setCurrentPage(page);
    if (scrollOffset() != oldOffset)
        emit viewChanged();
}

void PdfCanvas::jumpToPage(int page)
{
    if (page < 0 || page >= pageCount())
        return;
    const ViewPosition from = viewPosition();
    goToPage(page);
    recordJump(from);
}

PdfCanvas::ViewPosition PdfCanvas::viewPosition() const
{
    const QPointF origin = (scrollOffset() - pageRect(currentPage_).topLeft()) / zoom_;
    return {currentPage_, origin, zoom_, pagesPerRow_, fitted_};
}

void PdfCanvas::restoreViewPosition(const ViewPosition &position)
{
    stopScroll();
    setPagesPerRow(position.pagesPerRow);
    if (position.fitted != fitted_ || (!fitted_ && !qFuzzyCompare(position.zoom, zoom_)))
        applyZoom(position.zoom, position.fitted, {});
    adjustingGeometry_ = true;
    const QPointF offset = pageRect(position.page).topLeft() + position.origin * zoom_;
    setScrollOffset(offset);
    adjustingGeometry_ = false;
    setCurrentPage(position.page);
    viewport()->unsetCursor();
    emit viewChanged();
}

void PdfCanvas::recordJump(const ViewPosition &from)
{
    if (from == viewPosition())
        return;
    backHistory_.append(from);
    forwardHistory_.clear();
    emit navigationHistoryChanged(true, false);
}

void PdfCanvas::traverseHistory(QList<ViewPosition> &from, QList<ViewPosition> &to)
{
    if (from.isEmpty())
        return;
    to.append(viewPosition());
    restoreViewPosition(from.takeLast());
    emit navigationHistoryChanged(!backHistory_.isEmpty(), !forwardHistory_.isEmpty());
}

void PdfCanvas::goBack()
{
    traverseHistory(backHistory_, forwardHistory_);
}

void PdfCanvas::goForward()
{
    traverseHistory(forwardHistory_, backHistory_);
}

std::optional<QPdfLink> PdfCanvas::linkAt(const Location &location)
{
    if (!document_ || location.page < 0)
        return {};
    auto *links = linkCache_.object(location.page);
    if (!links) {
        if (!linkModel_) {
            linkModel_ = std::make_unique<QPdfLinkModel>();
            linkModel_->setDocument(document_);
        }
        linkModel_->setPage(location.page);
        links = new QList<QPdfLink>;
        const int rows = linkModel_->rowCount({});
        for (int row = 0; row < rows; ++row) {
            QPdfLink link = linkModel_->index(row, 0).data(int(QPdfLinkModel::Role::Link)).value<QPdfLink>();
            const QUrl url = link.url();
            if (url.isEmpty() ? link.page() >= 0 && link.page() < pageCount() : isWebLink(url))
                links->append(std::move(link));
        }
        linkCache_.insert(location.page, links);
    }
    for (const QPdfLink &link : std::as_const(*links)) {
        if (linkContains(link, location.point))
            return link;
    }
    return {};
}

void PdfCanvas::activateLink(const QPdfLink &link)
{
    if (!link.url().isEmpty()) {
        QDesktopServices::openUrl(link.url());
        return;
    }

    const ViewPosition from = viewPosition();
    // Qt PDF also supplies 1 for destinations with no explicit magnification.
    if (std::isfinite(link.zoom()) && link.zoom() > 0 && !qFuzzyCompare(link.zoom(), 1.0))
        applyZoom(link.zoom(), false, {});
    const QRectF rect = pageRect(link.page());
    const QPointF target = rect.topLeft() + link.location() * zoom_;
    const QPointF oldOffset = scrollOffset();
    const QRectF visible = QRectF(viewport()->rect()).translated(oldOffset);
    QPointF offset(oldOffset.x(), qBound(rect.top(), target.y(), rect.bottom()) - endMargin);
    if (rect.width() > visible.width())
        offset.setX(qBound(rect.left(), target.x(), rect.right()) - margin);
    else if (rect.left() < visible.left() || rect.right() > visible.right())
        offset.setX(rect.center().x() - visible.width() / 2);
    adjustingGeometry_ = true;
    setScrollOffset(offset);
    adjustingGeometry_ = false;
    setCurrentPage(link.page());
    viewport()->unsetCursor();
    if (scrollOffset() != oldOffset)
        emit viewChanged();
    recordJump(from);
}

QRectF PdfCanvas::visibleTextBounds(int page, const QList<QPolygonF> &polygons) const
{
    const QRectF pageInViewport = pageRect(page).translated(-scrollOffset());
    const QRectF clip = pageInViewport.intersected(viewport()->rect());
    if (clip.isEmpty())
        return {};

    QRectF visibleBounds;
    for (const QPolygonF &polygon : polygons) {
        const QRectF bounds = polygon.boundingRect();
        const QRectF inViewport(pageInViewport.topLeft() + bounds.topLeft() * zoom_, bounds.size() * zoom_);
        visibleBounds = visibleBounds.united(inViewport.intersected(clip));
    }
    return visibleBounds;
}

QRect PdfCanvas::visibleAnnotationBounds(const PdfAnnotation &annotation) const
{
    if (annotation.page < 0 || annotation.page >= pageCount())
        return {};
    return visibleTextBounds(annotation.page, annotation.polygons).toAlignedRect();
}

QRect PdfCanvas::visibleSelectionBounds()
{
    if (dragCursor_.page < 0 && !selection_.hasSelection())
        return {};
    QRectF visibleBounds;
    const auto visiblePages = pagesIntersecting(QRectF(viewport()->rect()).translated(scrollOffset()));
    for (int page : visiblePages)
        visibleBounds = visibleBounds.united(visibleTextBounds(page, selection_.boundsOnPage(page, dragAnchor_, dragCursor_)));
    return visibleBounds.toAlignedRect();
}

void PdfCanvas::paintEvent(QPaintEvent *)
{
    QPainter painter(viewport());
    const QRectF visible = viewport()->rect();
    painter.fillRect(visible, palette().color(QPalette::Window));
    if (pages_.isEmpty())
        return;

    const QPointF offset = scrollOffset();
    const QRectF documentViewport = visible.translated(offset);
    const qreal dpr = viewport()->devicePixelRatioF();
    const auto visiblePages = pagesIntersecting(documentViewport);
    const QColor paper = dark_ ? QColor::fromRgb(renderer_->darkPaperColor()) : QColor(Qt::white);
    painter.setRenderHint(QPainter::SmoothPixmapTransform);
    renderer_->beginFrame(dpr);
    for (int page : visiblePages) {
        const QRectF rect = pageRect(page).translated(-offset);
        painter.fillRect(rect.translated(0, 2).adjusted(-1, -1, 1, 1),
                         dark_ ? QColor(12, 12, 12, 100) : QColor(23, 31, 40, 27));
        painter.fillRect(rect, paper);
        renderer_->paintPageRaster(painter, page, rect, visible, dark_, paper);
        painter.save();
        painter.setClipRect(rect);
        painter.translate(rect.topLeft());
        painter.scale(zoom_, zoom_);
        paintAnnotations(painter, page);
        const auto selection = selection_.boundsOnPage(page, dragAnchor_, dragCursor_);
        if (!selection.isEmpty()) {
            painter.setPen(Qt::NoPen);
            painter.setBrush(QColor(75, 132, 212, 100));
            for (const QPolygonF &polygon : selection)
                painter.drawPolygon(polygon);
        }
        painter.restore();
    }
    // Keep the alternate appearance warm for the visible pages.
    for (int page : visiblePages)
        renderer_->prefetchPage(page, pageRect(page).size(), !dark_);
    const int firstRow = qMax(0, rowAtHeight(documentViewport.top()) - 1);
    const int lastRow = qMin(int(rows_.size()) - 1, rowAtHeight(documentViewport.bottom()) + 1);
    const int end = lastRow * pagesPerRow_ + rows_[lastRow].pageCount;
    for (int page = firstRow * pagesPerRow_; page < end; ++page) {
        const QRectF rect = pageRect(page);
        if (!rect.intersects(documentViewport))
            renderer_->prefetchPage(page, rect.size(), dark_);
    }
    renderer_->endFrame();
    selection_.queueFormulaAnalysis(*renderer_, currentPage_, visiblePages,
        [this](int page) { refreshDragAfterFormulaAnalysis(page); });
}

void PdfCanvas::paintAnnotations(QPainter &painter, int page)
{
    if (!annotations_)
        return;
    const auto [first, last] = annotationsByPage_.equal_range(page);
    for (auto position = first; position != last; ++position) {
        const PdfAnnotation &annotation = (*annotations_)[position.value()];
        if (annotation.polygons.isEmpty())
            continue;
        const bool active = annotation.id == activeAnnotation_;
        if (annotation.highlight || active) {
            QColor tint = annotation.color;
            tint.setAlpha(active ? 120 : 83);
            painter.setPen(Qt::NoPen);
            painter.setBrush(tint);
            for (const QPolygonF &polygon : annotation.polygons)
                painter.drawPolygon(polygon);
        }
        if (!annotation.comment.isEmpty()) {
            const QRectF marker = commentMarker(annotation, pages_[page].points.width(), zoom_);
            painter.setRenderHint(QPainter::Antialiasing);
            painter.setPen(Qt::NoPen);
            painter.setBrush(annotation.color);
            painter.drawRoundedRect(marker, 3 / zoom_, 3 / zoom_);
            QPen pen(QColor(35, 36, 39), 1.3 / zoom_, Qt::SolidLine, Qt::RoundCap);
            painter.setPen(pen);
            painter.drawLine(marker.topLeft() + QPointF(4, 6) / zoom_, marker.topRight() + QPointF(-4, 6) / zoom_);
            painter.drawLine(marker.topLeft() + QPointF(4, 9.5) / zoom_, marker.topRight() + QPointF(-6, 9.5) / zoom_);
        }
    }
}

QString PdfCanvas::annotationAt(const Location &location) const
{
    if (!annotations_ || location.page < 0)
        return {};
    const auto [first, last] = annotationsByPage_.equal_range(location.page);
    for (auto position = first; position != last; ++position) {
        const PdfAnnotation &annotation = (*annotations_)[position.value()];
        if (!annotation.comment.isEmpty() && !annotation.polygons.isEmpty()
            && commentMarker(annotation, pages_[location.page].points.width(), zoom_).contains(location.point))
            return annotation.id;
        if (annotation.highlight) {
            for (const QPolygonF &polygon : annotation.polygons) {
                if (polygon.containsPoint(location.point, Qt::OddEvenFill))
                    return annotation.id;
            }
        }
    }
    return {};
}

bool PdfCanvas::eventFilter(QObject *watched, QEvent *event)
{
    if (watched == frameWindow_ && event->type() == QEvent::UpdateRequest && scrollPending_)
        commitScroll();
    return QAbstractScrollArea::eventFilter(watched, event);
}

bool PdfCanvas::viewportEvent(QEvent *event)
{
    if (event->type() == QEvent::NativeGesture && !pages_.isEmpty()) {
        auto *gesture = static_cast<QNativeGestureEvent *>(event);
        switch (gesture->gestureType()) {
        case Qt::BeginNativeGesture:
            nativeZooming_ = false;
            break;
        case Qt::ZoomNativeGesture:
            nativeZooming_ = true;
            applyZoom(zoom_ * qMax(0.1, 1 + gesture->value()), false,
                      viewport()->mapFromGlobal(gesture->globalPosition()));
            return true;
        case Qt::EndNativeGesture:
            nativeZooming_ = false;
            break;
        default:
            break;
        }
    }
    if (event->type() == QEvent::Gesture && !nativeZooming_ && !pages_.isEmpty()) {
        auto *gestures = static_cast<QGestureEvent *>(event);
        if (auto *pinch = static_cast<QPinchGesture *>(gestures->gesture(Qt::PinchGesture))) {
            if (pinch->state() == Qt::GestureUpdated && pinch->changeFlags().testFlag(QPinchGesture::ScaleFactorChanged)
                && pinch->scaleFactor() > 0) {
                applyZoom(zoom_ * pinch->scaleFactor(), false, viewport()->mapFromGlobal(pinch->centerPoint()));
            }
            gestures->accept(pinch);
            return true;
        }
    }
    return QAbstractScrollArea::viewportEvent(event);
}

void PdfCanvas::wheelEvent(QWheelEvent *event)
{
    if (pages_.isEmpty()) {
        event->ignore();
        return;
    }
    if (event->modifiers().testFlag(Qt::ControlModifier)) {
        const qreal steps = (event->angleDelta().y() ? event->angleDelta().y() : event->pixelDelta().y()) / 120.0;
        zoomByWheel(steps, event->position());
        event->accept();
        return;
    }
    const QPoint angle = event->angleDelta();
    const QPoint pixels = event->pixelDelta();
    const bool precise = !pixels.isNull() || event->phase() != Qt::NoScrollPhase
        || angle.x() % 120 || angle.y() % 120;
    QPointF distance = pixels.isNull() ? QPointF(angle) * 1.2 : QPointF(pixels);
    if (event->modifiers().testFlag(Qt::ShiftModifier) && qAbs(distance.y()) > qAbs(distance.x()))
        distance = QPointF(distance.y(), 0);
    if (event->modifiers().testFlag(Qt::AltModifier))
        distance *= 3;
    if (distance.isNull()) {
        event->ignore();
        return;
    }
    animateScroll_ = !precise;
    if (!scrollPending_)
        lastScrollFrame_ = scrollClock_.elapsed();
    pendingScroll_ += distance;
    scheduleScroll();
    event->accept();
}

void PdfCanvas::scheduleScroll()
{
    if (scrollPending_)
        return;
    scrollPending_ = true;
    QWindow *surface = window()->windowHandle();
    if (surface != frameWindow_) {
        if (frameWindow_)
            frameWindow_->removeEventFilter(this);
        frameWindow_ = surface;
        if (frameWindow_)
            frameWindow_->installEventFilter(this);
    }
    if (frameWindow_ && frameWindow_->isExposed()) {
        frameWindow_->requestUpdate();
        scrollFallback_.start(34);
    } else {
        scrollFallback_.start(16);
    }
}

void PdfCanvas::commitScroll()
{
    if (!scrollPending_)
        return;
    scrollPending_ = false;
    scrollFallback_.stop();
    const qint64 now = scrollClock_.elapsed();
    const qreal blend = animateScroll_ ? 1 - std::exp(-qMax<qint64>(1, now - lastScrollFrame_) / 48.0) : 1;
    lastScrollFrame_ = now;
    auto advance = [blend](QScrollBar *bar, qreal &pending) {
        if (qAbs(pending) < 0.5)
            return;
        int pixels = qRound(pending * blend);
        if (pixels == 0)
            pixels = pending > 0 ? 1 : -1;
        const int old = bar->value();
        const int next = int(qBound(qint64(bar->minimum()), qint64(old) - pixels, qint64(bar->maximum())));
        bar->setValue(next);
        pending = old - next == pixels ? pending - pixels : 0;
    };
    advance(verticalScrollBar(), pendingScroll_.ry());
    advance(horizontalScrollBar(), pendingScroll_.rx());
    if (qAbs(pendingScroll_.x()) >= 0.5 || qAbs(pendingScroll_.y()) >= 0.5)
        scheduleScroll();
}

void PdfCanvas::stopScroll()
{
    scrollPending_ = false;
    pendingScroll_ = {};
    scrollFallback_.stop();
}

void PdfCanvas::refreshDragAfterFormulaAnalysis(int page)
{
    if (dragAnchor_.page >= 0 && (dragAnchor_.page == page || dragCursor_.page == page)) {
        dragAnchor_ = selection_.hitAt(selectionLocation_.page, selectionLocation_.point, true);
        updateSelection(dragPosition_);
    }
    viewport()->update();
}

QList<PdfCanvas::PageSelection> PdfCanvas::selectedText()
{
    if (dragCursor_.page >= 0)
        selection_.commitDrag(dragAnchor_, dragCursor_);
    QList<PageSelection> selected;
    for (int page = selection_.firstPage(); page >= 0 && page <= selection_.lastPage(); ++page) {
        const QPdfSelection *selection = selection_.selectionOnPage(page);
        if (selection && selection->isValid() && !selection->text().trimmed().isEmpty() && !selection->bounds().isEmpty())
            selected.append({page, *selection, selection_.groupedBounds(page, *selection)});
    }
    return selected;
}

void PdfCanvas::notifySelectionState()
{
    const bool selected = dragCursor_.page >= 0
        ? dragAnchor_.formula || dragCursor_.formula || dragAnchor_.order() != dragCursor_.order()
        : selection_.hasSelection();
    if (selected != hasSelection_) {
        hasSelection_ = selected;
        emit selectionChanged(selected);
    }
}

void PdfCanvas::clearSelection()
{
    selecting_ = false;
    dragAnchor_ = {};
    dragCursor_ = {};
    selection_.clear();
    viewport()->unsetCursor();
    notifySelectionState();
    viewport()->update();
}

void PdfCanvas::updateSelection(QPointF position)
{
    dragPosition_ = position;
    if (dragAnchor_.page < 0) {
        if (QLineF(selectionPress_, position).length() <= 2)
            return;
        dragAnchor_ = selection_.hitAt(selectionLocation_.page, selectionLocation_.point, true);
        if (dragAnchor_.page < 0) {
            selecting_ = false;
            return;
        }
        if (pagesPerRow_ > 1)
            setCurrentPage(selectionLocation_.page);
        viewport()->setCursor(Qt::IBeamCursor);
    }
    const Location location = locationAt(position, true);
    const TextHit cursor = selection_.hitAt(location.page, location.point, false);
    if (cursor.page < 0)
        return;
    const bool hadCursor = dragCursor_.page >= 0;
    const TextHit previous = hadCursor ? dragCursor_ : dragAnchor_;
    dragCursor_ = cursor;
    if (!previous.formula && !cursor.formula && previous.order() == cursor.order())
        return;
    if (hadCursor && previous.page == cursor.page && previous.formula && cursor.formula
        && previous.formula->first == cursor.formula->first)
        return;

    QRectF dirty;
    const auto visiblePages = pagesIntersecting(QRectF(viewport()->rect()).translated(scrollOffset()));
    for (int page : visiblePages)
        dirty = dirty.united(visibleTextBounds(page, selection_.dragBoundsOnPage(page, previous, cursor)));
    if (!dirty.isEmpty())
        viewport()->update(dirty.toAlignedRect().adjusted(-1, -1, 1, 1));
    notifySelectionState();
}

void PdfCanvas::mousePressEvent(QMouseEvent *event)
{
    if (event->button() == Qt::BackButton || event->button() == Qt::ForwardButton) {
        event->accept();
        return;
    }
    if (event->button() != Qt::LeftButton || pages_.isEmpty()) {
        QAbstractScrollArea::mousePressEvent(event);
        return;
    }
    setFocus(Qt::MouseFocusReason);
    stopScroll();
    clearSelection();
    selectionPress_ = event->position();
    selectionLocation_ = locationAt(selectionPress_);
    selecting_ = selectionLocation_.page >= 0;
    event->accept();
}

void PdfCanvas::mouseMoveEvent(QMouseEvent *event)
{
    if (selecting_ && event->buttons().testFlag(Qt::LeftButton)) {
        updateSelection(event->position());
        event->accept();
        return;
    }
    if (event->buttons() == Qt::NoButton) {
        const Location location = locationAt(event->position());
        if (annotationAt(location).isEmpty() && linkAt(location))
            viewport()->setCursor(Qt::PointingHandCursor);
        else
            viewport()->unsetCursor();
    }
    QAbstractScrollArea::mouseMoveEvent(event);
}

void PdfCanvas::mouseReleaseEvent(QMouseEvent *event)
{
    if (event->button() == Qt::BackButton || event->button() == Qt::ForwardButton) {
        if (event->button() == Qt::BackButton)
            goBack();
        else
            goForward();
        event->accept();
        return;
    }
    if (selecting_ && event->button() == Qt::LeftButton) {
        updateSelection(event->position());
        selecting_ = false;
        viewport()->unsetCursor();
        const bool dragged = dragAnchor_.page >= 0;
        if (dragged) {
            selection_.commitDrag(dragAnchor_, dragCursor_);
            dragAnchor_ = {};
            dragCursor_ = {};
            notifySelectionState();
            viewport()->update();
        }
        if (!dragged && QLineF(selectionPress_, event->position()).length() <= 2) {
            const QString id = annotationAt(selectionLocation_);
            if (id.isEmpty()) {
                const auto link = linkAt(selectionLocation_);
                const Location release = locationAt(event->position());
                if (link && release.page == selectionLocation_.page && linkContains(*link, release.point)) {
                    activateLink(*link);
                    event->accept();
                    return;
                }
            }
            if (pagesPerRow_ > 1)
                setCurrentPage(selectionLocation_.page);
            if (!id.isEmpty())
                emit annotationActivated(id);
        }
        if (hasSelection_)
            emit selectionCompleted();
        event->accept();
        return;
    }
    QAbstractScrollArea::mouseReleaseEvent(event);
}

void PdfCanvas::mouseDoubleClickEvent(QMouseEvent *event)
{
    if (event->button() == Qt::LeftButton) {
        const Location location = locationAt(event->position());
        if (selection_.selectWordOrFormula(location.page, location.point)) {
            selecting_ = false;
            notifySelectionState();
            viewport()->update();
            emit selectionCompleted();
            event->accept();
            return;
        }
    }
    QAbstractScrollArea::mouseDoubleClickEvent(event);
}

void PdfCanvas::contextMenuEvent(QContextMenuEvent *event)
{
    if (hasSelection_) {
        emit selectionMenuRequested(event->globalPos());
        event->accept();
        return;
    }
    QAbstractScrollArea::contextMenuEvent(event);
}

} // namespace pdfreader

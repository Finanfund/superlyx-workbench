#pragma once

#include "PdfTextSelection.h"

#include <QAbstractScrollArea>
#include <QCache>
#include <QElapsedTimer>
#include <QMultiHash>
#include <QPdfLink>
#include <QPdfSelection>
#include <QPointer>
#include <QTimer>

#include <array>
#include <memory>
#include <optional>
#include <utility>

class QColor;
class QPdfDocument;
class QPdfLinkModel;
class QWindow;

namespace lyx::frontend { class PdfPreviewRenderer; }

namespace pdfreader {

struct PdfAnnotation;

class PdfCanvas final : public QAbstractScrollArea
{
    Q_OBJECT

public:
    struct PageSelection {
        int page;
        QPdfSelection selection;
        QList<QPolygonF> polygons;
    };

    explicit PdfCanvas(QWidget *parent = nullptr);
    ~PdfCanvas() override;

    void setDocument(QPdfDocument *document, const QString &path = {}, const QString &password = {});
    void closeDocumentSource();
    void reopenDocumentSource(QPdfDocument *document, const QString &path);
    void setAnnotations(const QList<PdfAnnotation> *annotations);
    void setActiveAnnotation(const QString &id);
    void setDarkMode(bool dark);
    void setDarkPaperColor(const QColor &color);
    void setPagesPerRow(int count);
    void setZoom(qreal zoom);
    void zoomByWheel(qreal steps, QPointF anchor);
    void fitWidth();
    void goToPage(int page);
    void jumpToPage(int page);
    void goBack();
    void goForward();
    void clearSelection();
    QList<PageSelection> selectedText();
    QRect visibleSelectionBounds();
    QRect visibleAnnotationBounds(const PdfAnnotation &annotation) const;
    int pageCount() const;
    int pagesPerRow() const { return pagesPerRow_; }
    int currentPage() const { return currentPage_; }
    qreal zoom() const { return zoom_; }
    bool isFitted() const { return fitted_; }

signals:
    void pageChanged(int page);
    void pagesPerRowChanged(int count);
    void zoomChanged(qreal zoom, bool fitted);
    void navigationHistoryChanged(bool canGoBack, bool canGoForward);
    void selectionChanged(bool selected);
    void selectionCompleted();
    void selectionMenuRequested(QPoint globalPosition);
    void annotationActivated(QString id);
    void viewChanged();

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;
    bool viewportEvent(QEvent *event) override;
    void resizeEvent(QResizeEvent *event) override;
    void scrollContentsBy(int dx, int dy) override;
    void paintEvent(QPaintEvent *event) override;
    void wheelEvent(QWheelEvent *event) override;
    void contextMenuEvent(QContextMenuEvent *event) override;
    void mousePressEvent(QMouseEvent *event) override;
    void mouseMoveEvent(QMouseEvent *event) override;
    void mouseReleaseEvent(QMouseEvent *event) override;
    void mouseDoubleClickEvent(QMouseEvent *event) override;

private:
    struct PageGeometry {
        QSizeF points;
        qreal widthBefore = 0;
    };
    struct RowGeometry {
        QSizeF points{0, 0};
        qreal heightBefore;
        int pageCount;
    };
    struct Location {
        int page = -1;
        QPointF point;
    };
    struct ViewPosition {
        int page;
        QPointF origin;
        qreal zoom;
        int pagesPerRow;
        bool fitted;
        bool operator==(const ViewPosition &) const = default;
    };
    using TextHit = lyx::frontend::PdfTextSelection::Hit;

    void rebuildRows();
    qreal rowTop(int row) const;
    QRectF pageRect(int page) const;
    int rowAtHeight(qreal documentY) const;
    QList<int> pagesIntersecting(const QRectF &bounds) const;
    QPointF scrollOffset() const;
    void setScrollOffset(QPointF offset);
    QRectF visibleTextBounds(int page, const QList<QPolygonF> &polygons) const;
    Location locationAt(QPointF position, bool nearest = false) const;
    void refreshScrollRanges();
    void refreshCurrentPage();
    void setCurrentPage(int page);
    void applyZoom(qreal zoom, bool fitted, QPointF anchor);
    qreal fittedZoom() const;
    void scheduleScroll();
    void commitScroll();
    void stopScroll();
    ViewPosition viewPosition() const;
    void restoreViewPosition(const ViewPosition &position);
    void recordJump(const ViewPosition &from);
    void traverseHistory(QList<ViewPosition> &from, QList<ViewPosition> &to);
    std::optional<QPdfLink> linkAt(const Location &location);
    void activateLink(const QPdfLink &link);
    void paintAnnotations(QPainter &painter, int page);
    QString annotationAt(const Location &location) const;
    void refreshDragAfterFormulaAnalysis(int page);
    void updateSelection(QPointF position);
    void notifySelectionState();

    std::unique_ptr<lyx::frontend::PdfPreviewRenderer> renderer_;
    QPointer<QPdfDocument> document_;
    lyx::frontend::PdfTextSelection selection_{document_};
    std::unique_ptr<QPdfLinkModel> linkModel_;
    QCache<int, QList<QPdfLink>> linkCache_{8};
    QList<ViewPosition> backHistory_;
    QList<ViewPosition> forwardHistory_;
    QList<PageGeometry> pages_;
    QList<RowGeometry> rows_;
    static constexpr int maximumPagesPerRow = 3;
    std::array<qreal, maximumPagesPerRow> widestRows_{};
    qreal rowsHeight_ = 0;
    qreal documentWidth_ = 0;
    qreal zoom_ = 1;
    int currentPage_ = 0;
    int pagesPerRow_ = 1;
    bool fitted_ = true;
    bool dark_ = false;
    bool adjustingGeometry_ = false;
    const QList<PdfAnnotation> *annotations_ = nullptr;
    QMultiHash<int, qsizetype> annotationsByPage_;
    QString activeAnnotation_;
    QPointF selectionPress_;
    QPointF dragPosition_;
    Location selectionLocation_;
    TextHit dragAnchor_;
    TextHit dragCursor_;
    bool hasSelection_ = false;
    bool selecting_ = false;
    QPointer<QWindow> frameWindow_;
    QTimer scrollFallback_;
    QElapsedTimer scrollClock_;
    QPointF pendingScroll_;
    qint64 lastScrollFrame_ = 0;
    bool animateScroll_ = false;
    bool scrollPending_ = false;
    bool nativeZooming_ = false;
};

} // namespace pdfreader

#include "ReaderWindow.h"

#include "PdfCanvas.h"
#include "PdfPrinting.h"
#include "PaintedIcon.h"

#include <QAction>
#include <QApplication>
#include <QButtonGroup>
#include <QClipboard>
#include <QCloseEvent>
#include <QComboBox>
#include <QDesktopServices>
#include <QDragEnterEvent>
#include <QFileDialog>
#include <QFileInfo>
#include <QHBoxLayout>
#include <QInputDialog>
#include <QIntValidator>
#include <QLabel>
#include <QLineEdit>
#include <QMenu>
#include <QMessageBox>
#include <QMimeData>
#include <QMouseEvent>
#include <QPainter>
#include <QPainterPath>
#include <QPdfDocument>
#include <QPlainTextEdit>
#include <QPointer>
#include <QPrintDialog>
#include <QPrinter>
#include <QPushButton>
#include <QResizeEvent>
#include <QSettings>
#include <QShortcut>
#include <QSignalBlocker>
#include <QStackedWidget>
#include <QStyleHints>
#include <QToolButton>
#include <QToolTip>
#include <QUuid>
#include <QWheelEvent>
#include <QWindow>

#ifdef Q_OS_WIN
#include <QtCore/qt_windows.h>
#include <windowsx.h>
#endif

#include <algorithm>
#include <array>

namespace pdfreader {
namespace {

enum class Symbol { Folder, Save, OpenFolder, Print, Back, Forward, Previous, Next, Minus, Plus, Fit, SinglePage,
                    TwoPages, ThreePages, Sun, Moon, Settings, Comment, Close, File };

constexpr std::array pageLayoutSymbols = {Symbol::SinglePage, Symbol::TwoPages, Symbol::ThreePages};

struct HighlightColor {
    const char *name;
    const char *value;
};

const std::array colors = {
    HighlightColor{"Yellow", "#f9db59"}, HighlightColor{"Green", "#9cda81"},
    HighlightColor{"Pink", "#f79cb1"}, HighlightColor{"Purple", "#c49cef"},
    HighlightColor{"Blue", "#90cafa"}
};
constexpr std::array zoomLevels = {5, 10, 25, 50, 67, 75, 90, 100, 110, 125, 150,
                                    175, 200, 250, 300, 400, 600, 800};

class ReaderComboBox final : public QComboBox
{
public:
    using QComboBox::QComboBox;

protected:
    void paintEvent(QPaintEvent *event) override
    {
        QComboBox::paintEvent(event);
        QPainter painter(this);
        painter.setRenderHint(QPainter::Antialiasing);
        painter.setPen(QPen(palette().color(isEnabled() ? QPalette::Active : QPalette::Disabled, QPalette::Text),
                            1.2, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
        const QPointF middle(width() - 13, height() / 2.0);
        painter.drawPolyline(QPolygonF(QList<QPointF>{middle + QPointF(-3, -1.5),
                                                       middle + QPointF(0, 1.5),
                                                       middle + QPointF(3, -1.5)}));
    }
};

void paintSymbol(QPainter &painter, Symbol symbol, const QColor &color)
{
    painter.setRenderHint(QPainter::Antialiasing);
    painter.setPen(QPen(color, 1.4, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
    auto stroke = [&painter](std::initializer_list<QPointF> points) {
        painter.drawPolyline(QPolygonF(QList<QPointF>(points)));
    };
    switch (symbol) {
    case Symbol::Folder:
        stroke({{2, 5}, {7, 5}, {9.5, 7}, {16, 7}, {16, 14.5}, {2, 14.5}, {2, 5}});
        break;
    case Symbol::Save:
        stroke({{2.5, 2.5}, {12.5, 2.5}, {15.5, 5.5}, {15.5, 15.5}, {2.5, 15.5}, {2.5, 2.5}});
        stroke({{5.5, 2.5}, {5.5, 7}, {11.5, 7}, {11.5, 2.5}});
        stroke({{5.5, 15.5}, {5.5, 10.5}, {12.5, 10.5}, {12.5, 15.5}});
        break;
    case Symbol::OpenFolder:
        stroke({{10, 5}, {9, 5}, {7, 3.5}, {2, 3.5}, {2, 14.5}, {15, 14.5}, {15, 9.5}});
        stroke({{9, 10}, {16, 3}});
        stroke({{12, 3}, {16, 3}, {16, 7}});
        break;
    case Symbol::Print:
        stroke({{5, 6}, {5, 2}, {13, 2}, {13, 6}});
        stroke({{5, 12.5}, {2.5, 12.5}, {2.5, 6}, {15.5, 6}, {15.5, 12.5}, {13, 12.5}});
        painter.drawRect(QRectF(5, 10, 8, 6));
        painter.drawLine(QPointF(12.2, 8), QPointF(13.2, 8));
        break;
    case Symbol::Back:
        stroke({{9, 4}, {4, 9}, {9, 14}});
        stroke({{4, 9}, {15, 9}});
        break;
    case Symbol::Forward:
        stroke({{9, 4}, {14, 9}, {9, 14}});
        stroke({{3, 9}, {14, 9}});
        break;
    case Symbol::Previous:
        stroke({{11.5, 3.5}, {6, 9}, {11.5, 14.5}});
        break;
    case Symbol::Next:
        stroke({{6.5, 3.5}, {12, 9}, {6.5, 14.5}});
        break;
    case Symbol::Minus:
        stroke({{4, 9}, {14, 9}});
        break;
    case Symbol::Plus:
        stroke({{4, 9}, {14, 9}});
        stroke({{9, 4}, {9, 14}});
        break;
    case Symbol::Fit:
        stroke({{2, 5.5}, {2, 12.5}});
        stroke({{16, 5.5}, {16, 12.5}});
        stroke({{4, 9}, {14, 9}});
        stroke({{6.5, 6.5}, {4, 9}, {6.5, 11.5}});
        stroke({{11.5, 6.5}, {14, 9}, {11.5, 11.5}});
        break;
    case Symbol::SinglePage:
        painter.drawRoundedRect(QRectF(4, 2.5, 10, 13), 0.7, 0.7);
        break;
    case Symbol::TwoPages:
        painter.drawRoundedRect(QRectF(1.5, 3.5, 6, 11), 0.6, 0.6);
        painter.drawRoundedRect(QRectF(10.5, 3.5, 6, 11), 0.6, 0.6);
        break;
    case Symbol::ThreePages:
        for (int page = 0; page < 3; ++page)
            painter.drawRoundedRect(QRectF(1.25 + 5.9 * page, 4.5, 3.7, 9), 0.5, 0.5);
        break;
    case Symbol::Sun:
        painter.drawEllipse(QPointF(9, 9), 3.4, 3.4);
        for (int i = 0; i < 8; ++i) {
            painter.save();
            painter.translate(9, 9);
            painter.rotate(i * 45);
            painter.drawLine(QPointF(5.6, 0), QPointF(7.3, 0));
            painter.restore();
        }
        break;
    case Symbol::Moon: {
        QPainterPath path;
        path.moveTo(10, 2.2);
        path.cubicTo(4.1, 1.8, 1.6, 6.1, 2.8, 10.8);
        path.cubicTo(4, 15.6, 11.3, 17.8, 15.8, 12.5);
        path.cubicTo(10.7, 13.6, 6.3, 7.5, 10, 2.2);
        painter.drawPath(path);
        break;
    }
    case Symbol::Settings:
        stroke({{7.5, 2}, {10.5, 2}, {11.2, 4}, {12.4, 4.7}, {14.5, 4.4}, {16, 7}, {14.6, 8.7}, {14.6, 9.3},
                {16, 11}, {14.5, 13.6}, {12.4, 13.3}, {11.2, 14}, {10.5, 16}, {7.5, 16}, {6.8, 14},
                {5.6, 13.3}, {3.5, 13.6}, {2, 11}, {3.4, 9.3}, {3.4, 8.7}, {2, 7}, {3.5, 4.4},
                {5.6, 4.7}, {6.8, 4}, {7.5, 2}});
        painter.drawEllipse(QRectF(6.5, 6.5, 5, 5));
        break;
    case Symbol::Comment:
        stroke({{2.5, 3.5}, {15.5, 3.5}, {15.5, 12.5}, {8, 12.5}, {5, 15.5}, {5, 12.5}, {2.5, 12.5}, {2.5, 3.5}});
        stroke({{7, 8}, {11, 8}});
        stroke({{9, 6}, {9, 10}});
        break;
    case Symbol::Close:
        stroke({{5, 5}, {13, 13}});
        stroke({{13, 5}, {5, 13}});
        break;
    case Symbol::File:
        stroke({{4.5, 2}, {10.5, 2}, {14, 5.5}, {14, 16}, {4.5, 16}, {4.5, 2}});
        stroke({{10.5, 2}, {10.5, 5.5}, {14, 5.5}});
        stroke({{7, 9}, {11.5, 9}});
        stroke({{7, 12}, {11.5, 12}});
        break;
    }
}

QIcon icon(Symbol symbol, QColor color)
{
    return lyx::frontend::paintedIcon(QSize(18, 18), [symbol, color](QPainter &painter, const QSize &size) {
        painter.scale(size.width() / 18.0, size.height() / 18.0);
        paintSymbol(painter, symbol, color);
    });
}

QToolButton *tool(QWidget *parent, const QString &label, const QString &objectName)
{
    auto *button = new QToolButton(parent);
    button->setObjectName(objectName);
    button->setAccessibleName(label);
    button->setToolTip(label);
    button->setIconSize(QSize(16, 16));
    button->setFixedHeight(30);
    button->setCursor(Qt::PointingHandCursor);
    return button;
}

void separator(QHBoxLayout *row)
{
    auto *line = new QWidget(row->parentWidget());
    line->setObjectName(QStringLiteral("toolSeparator"));
    line->setFixedSize(1, 23);
    row->addSpacing(7);
    row->addWidget(line);
    row->addSpacing(7);
}

bool isPdfUrl(const QUrl &url)
{
    return url.isLocalFile() && QFileInfo(url.toLocalFile()).suffix().compare(QStringLiteral("pdf"), Qt::CaseInsensitive) == 0;
}

PdfAnnotation makeAnnotation(const PdfCanvas::PageSelection &text, const QColor &color)
{
    PdfAnnotation annotation;
    annotation.page = text.page;
    annotation.color = color;
    annotation.polygons = text.polygons;
    annotation.selectedText = text.selection.text();
    return annotation;
}

QString errorText(QPdfDocument::Error error)
{
    switch (error) {
    case QPdfDocument::Error::FileNotFound: return QObject::tr("The file could not be found or read.");
    case QPdfDocument::Error::InvalidFileFormat: return QObject::tr("The file does not contain a valid PDF.");
    case QPdfDocument::Error::UnsupportedSecurityScheme: return QObject::tr("This PDF uses an unsupported security format.");
    default: return QObject::tr("The PDF could not be opened.");
    }
}

QSettings readerSettings()
{
    return QSettings(QSettings::defaultFormat(), QSettings::UserScope,
                     QStringLiteral("SuperLyX"), QStringLiteral("PDF Reader"));
}

} // namespace

ReaderWindow::ReaderWindow(QWidget *parent)
    : QMainWindow(parent)
{
    setMinimumSize(580, 400);
    resize(1120, 800);
    setWindowTitle(tr("SuperLyX PDF Reader"));
    setAcceptDrops(true);

    auto *content = new QWidget(this);
    auto *layout = new QVBoxLayout(content);
    layout->setContentsMargins(0, 0, 0, 0);
    layout->setSpacing(0);
    auto *toolbar = new QWidget(content);
    toolbar->setObjectName(QStringLiteral("toolbar"));
    toolbarLayout_ = new QBoxLayout(QBoxLayout::LeftToRight, toolbar);
    toolbarLayout_->setContentsMargins(16, 7, 12, 7);
    toolbarLayout_->setSpacing(9);
    documentControls_ = new QWidget(toolbar);
    auto *controls = new QHBoxLayout(documentControls_);
    controls->setContentsMargins(0, 0, 0, 0);
    controls->setSpacing(4);

    openButton_ = tool(documentControls_, tr("Open PDF (Ctrl+O)"), QStringLiteral("openPdf"));
    openButton_->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
    openButton_->setText(tr("Open"));
    controls->addWidget(openButton_);
    saveButton_ = tool(documentControls_, tr("Save highlights to PDF (Ctrl+S)"), QStringLiteral("savePdf"));
    saveButton_->setShortcut(QKeySequence::Save);
    controls->addWidget(saveButton_);
    openFolderButton_ = tool(documentControls_, tr("Open containing folder in File Explorer"),
                             QStringLiteral("openContainingFolder"));
    controls->addWidget(openFolderButton_);
    printButton_ = tool(documentControls_, tr("Print PDF (Ctrl+P)"), QStringLiteral("printPdf"));
    printButton_->setShortcut(QKeySequence::Print);
    controls->addWidget(printButton_);
    separator(controls);
    auto *navigation = new QWidget(documentControls_);
    navigation->setObjectName(QStringLiteral("navigationHistory"));
    auto *navigationButtons = new QHBoxLayout(navigation);
    navigationButtons->setContentsMargins(0, 0, 4, 0);
    navigationButtons->setSpacing(1);
    navigationBack_ = tool(navigation, tr("Back (Alt+Left or Ctrl+[)"), QStringLiteral("navigationBack"));
    navigationForward_ = tool(navigation, tr("Forward (Alt+Right or Ctrl+])"), QStringLiteral("navigationForward"));
    for (auto *button : {navigationBack_, navigationForward_}) {
        button->setProperty("plain", true);
        button->setEnabled(false);
        navigationButtons->addWidget(button);
    }
    controls->addWidget(navigation);
    navigation->hide();
    previousPage_ = tool(documentControls_, tr("Previous page"), QStringLiteral("previousPage"));
    previousPage_->setProperty("plain", true);
    controls->addWidget(previousPage_);
    pageNumber_ = new QLineEdit(documentControls_);
    pageNumber_->setObjectName(QStringLiteral("pageNumber"));
    pageNumber_->setAccessibleName(tr("Page number"));
    pageNumber_->setAlignment(Qt::AlignCenter);
    pageNumber_->setFixedSize(48, 30);
    pageNumber_->setValidator(new QIntValidator(1, 1, pageNumber_));
    controls->addWidget(pageNumber_);
    pageTotal_ = new QLabel(documentControls_);
    pageTotal_->setObjectName(QStringLiteral("pageTotal"));
    controls->addWidget(pageTotal_);
    nextPage_ = tool(documentControls_, tr("Next page"), QStringLiteral("nextPage"));
    nextPage_->setProperty("plain", true);
    controls->addWidget(nextPage_);
    toolbarLayout_->addWidget(documentControls_, 0, Qt::AlignLeft);

    previewControls_ = new QWidget(toolbar);
    controls = new QHBoxLayout(previewControls_);
    controls->setContentsMargins(0, 0, 0, 0);
    controls->setSpacing(4);
    zoomOut_ = tool(previewControls_, tr("Zoom out"), QStringLiteral("zoomOut"));
    controls->addWidget(zoomOut_);
    zoomBox_ = new ReaderComboBox(previewControls_);
    zoomBox_->setObjectName(QStringLiteral("zoomLevel"));
    zoomBox_->setAccessibleName(tr("Zoom percentage"));
    zoomBox_->setFixedSize(83, 30);
    zoomBox_->addItem(QStringLiteral("100%"));
    for (const int zoom : zoomLevels)
        zoomBox_->addItem(QStringLiteral("%1%").arg(zoom), zoom);
    controls->addWidget(zoomBox_);
    zoomIn_ = tool(previewControls_, tr("Zoom in"), QStringLiteral("zoomIn"));
    controls->addWidget(zoomIn_);
    separator(controls);

    fitWidth_ = tool(previewControls_, tr("Fit width (Ctrl+1)"), QStringLiteral("fitWidth"));
    fitWidth_->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
    fitWidth_->setText(tr("Fit width"));
    fitWidth_->setMinimumWidth(102);
    fitWidth_->setCheckable(true);
    controls->addWidget(fitWidth_);
    pageLayouts_ = new QButtonGroup(previewControls_);
    const std::array layoutLabels = {tr("Single page"), tr("Two pages"), tr("Three pages")};
    for (int index = 0; index < int(layoutLabels.size()); ++index) {
        const int pages = index + 1;
        auto *button = tool(previewControls_, layoutLabels[index], QStringLiteral("pageLayout%1").arg(pages));
        button->setIconSize(QSize(18, 18));
        button->setMinimumWidth(34);
        button->setCheckable(true);
        pageLayouts_->addButton(button, pages);
        controls->addWidget(button);
    }
    pageLayouts_->button(1)->setChecked(true);
    separator(controls);

    pdfThemeButton_ = tool(previewControls_, tr("PDF appearance"), QStringLiteral("pdfTheme"));
    pdfThemeButton_->setCheckable(true);
    pdfThemeButton_->setAccessibleName(tr("Dark PDF preview"));
    controls->addWidget(pdfThemeButton_);
    settingsButton_ = tool(previewControls_, tr("Settings"), QStringLiteral("readerSettings"));
    controls->addWidget(settingsButton_);
    toolbarLayout_->addWidget(previewControls_, 0, Qt::AlignLeft);
    toolbarLayout_->addStretch();
    layout->addWidget(toolbar);

    workArea_ = new QStackedWidget(content);
    auto *empty = new QWidget(workArea_);
    empty->setObjectName(QStringLiteral("emptyState"));
    auto *emptyLayout = new QVBoxLayout(empty);
    emptyLayout->setSpacing(12);
    emptyLayout->addStretch();
    emptyOpen_ = new QPushButton(tr("Open PDF"), empty);
    emptyOpen_->setObjectName(QStringLiteral("emptyOpen"));
    emptyOpen_->setIconSize(QSize(19, 19));
    emptyOpen_->setMinimumHeight(37);
    emptyOpen_->setCursor(Qt::PointingHandCursor);
    emptyLayout->addWidget(emptyOpen_, 0, Qt::AlignHCenter);
    emptyLayout->addStretch();
    canvas_ = new PdfCanvas(workArea_);
    canvas_->setObjectName(QStringLiteral("pdfCanvas"));
    workArea_->addWidget(empty);
    workArea_->addWidget(canvas_);
    layout->addWidget(workArea_, 1);
    annotationFooter_ = new QWidget(content);
    annotationFooter_->setObjectName(QStringLiteral("annotationFooter"));
    annotationFooter_->setAttribute(Qt::WA_StyledBackground);
    auto *footerLayout = new QHBoxLayout(annotationFooter_);
    footerLayout->setContentsMargins(5, 5, 5, 5);
    layout->addWidget(annotationFooter_);
    annotationFooter_->hide();
    setCentralWidget(content);

    selectionBar_ = new QWidget(canvas_->viewport());
    selectionBar_->setObjectName(QStringLiteral("selectionBar"));
    selectionBar_->setAttribute(Qt::WA_StyledBackground);
    auto *swatches = new QHBoxLayout(selectionBar_);
    swatches->setContentsMargins(7, 4, 7, 4);
    swatches->setSpacing(4);
    for (const HighlightColor &color : colors) {
        const QString label = tr("Highlight in %1").arg(tr(color.name).toLower());
        auto *swatch = tool(selectionBar_, label, QStringLiteral("highlight") + QString::fromLatin1(color.name));
        swatch->setFixedSize(21, 21);
        const QColor value(QString::fromLatin1(color.value));
        swatch->setStyleSheet(QStringLiteral("QToolButton { background: %1; border: 1px solid %2; border-radius: 4px; }"
                                             "QToolButton:hover { border: 2px solid #255fbe; }")
                                 .arg(value.name(), value.darker(109).name()));
        swatches->addWidget(swatch);
        connect(swatch, &QToolButton::clicked, this, [this, value] { addHighlight(value); });
    }
    separator(swatches);
    commentButton_ = tool(selectionBar_, tr("Add comment"), QStringLiteral("addComment"));
    commentButton_->setFixedHeight(23);
    commentButton_->setProperty("plain", true);
    swatches->addWidget(commentButton_);
    selectionBar_->hide();

    noteCard_ = new QWidget(canvas_->viewport());
    noteCard_->setObjectName(QStringLiteral("noteCard"));
    noteCard_->setAttribute(Qt::WA_StyledBackground);
    noteCard_->setFixedWidth(264);
    auto *noteLayout = new QVBoxLayout(noteCard_);
    noteLayout->setContentsMargins(11, 6, 11, 9);
    noteLayout->setSpacing(6);
    auto *noteHead = new QHBoxLayout;
    noteHeading_ = new QLabel(noteCard_);
    noteHeading_->setObjectName(QStringLiteral("noteHeading"));
    noteHead->addWidget(noteHeading_, 1);
    noteClose_ = tool(noteCard_, tr("Close comment"), QStringLiteral("closeComment"));
    noteClose_->setFixedSize(23, 23);
    noteClose_->setProperty("plain", true);
    noteHead->addWidget(noteClose_);
    noteLayout->addLayout(noteHead);
    noteBody_ = new QVBoxLayout;
    noteBody_->setSpacing(6);
    noteLayout->addLayout(noteBody_);
    noteCard_->hide();

    connect(openButton_, &QToolButton::clicked, this, &ReaderWindow::choosePdf);
    connect(saveButton_, &QToolButton::clicked, this, &ReaderWindow::savePdf);
    connect(openFolderButton_, &QToolButton::clicked, this, [this] {
        if (!QDesktopServices::openUrl(QUrl::fromLocalFile(documentDirectory_)))
            QMessageBox::warning(this, tr("Open containing folder"), tr("Could not open the PDF folder."));
    });
    connect(printButton_, &QToolButton::clicked, this, &ReaderWindow::printPdf);
    connect(emptyOpen_, &QPushButton::clicked, this, &ReaderWindow::choosePdf);
    connect(navigationBack_, &QToolButton::clicked, canvas_, &PdfCanvas::goBack);
    connect(navigationForward_, &QToolButton::clicked, canvas_, &PdfCanvas::goForward);
    connect(previousPage_, &QToolButton::clicked, this, [this] { canvas_->goToPage(canvas_->currentPage() - 1); });
    connect(nextPage_, &QToolButton::clicked, this, [this] { canvas_->goToPage(canvas_->currentPage() + 1); });
    connect(canvas_, &PdfCanvas::pageChanged, this, [this](int) { resetPageNumber(); });
    connect(pageNumber_, &QLineEdit::returnPressed, this, [this] {
        canvas_->jumpToPage(pageNumber_->text().toInt() - 1);
        resetPageNumber();
        canvas_->setFocus();
    });
    connect(pageNumber_, &QLineEdit::editingFinished, this, &ReaderWindow::resetPageNumber);
    connect(zoomOut_, &QToolButton::clicked, this, [this] { stepZoom(false); });
    connect(zoomIn_, &QToolButton::clicked, this, [this] { stepZoom(true); });
    connect(zoomBox_, &QComboBox::activated, this, [this](int index) {
        if (const QVariant zoom = zoomBox_->itemData(index); zoom.isValid())
            canvas_->setZoom(zoom.toDouble() / 100);
        updateZoomControl(canvas_->zoom(), canvas_->isFitted());
    });
    connect(fitWidth_, &QToolButton::clicked, this, [this] {
        canvas_->fitWidth();
        fitWidth_->setChecked(canvas_->isFitted());
    });
    connect(canvas_, &PdfCanvas::zoomChanged, this, &ReaderWindow::updateZoomControl);
    connect(pageLayouts_, &QButtonGroup::idClicked, canvas_, &PdfCanvas::setPagesPerRow);
    connect(canvas_, &PdfCanvas::pagesPerRowChanged, this, [this](int count) {
        pageLayouts_->button(count)->setChecked(true);
    });
    connect(pdfThemeButton_, &QToolButton::clicked, this, &ReaderWindow::setPdfDarkMode);
    connect(settingsButton_, &QToolButton::clicked, this, &ReaderWindow::openReaderSettings);
    connect(QApplication::styleHints(), &QStyleHints::colorSchemeChanged, this, &ReaderWindow::applySystemTheme,
            Qt::QueuedConnection);
    connect(canvas_, &PdfCanvas::selectionChanged, this, [this](bool selected) {
        if (!selected) {
            selectionReady_ = false;
            refreshOverlays();
        }
    });
    connect(canvas_, &PdfCanvas::selectionCompleted, this, [this] {
        selectionReady_ = true;
        refreshOverlays();
    });
    connect(canvas_, &PdfCanvas::selectionMenuRequested, this, &ReaderWindow::showSelectionMenu);
    connect(canvas_, &PdfCanvas::annotationActivated, this, &ReaderWindow::openAnnotation);
    connect(canvas_, &PdfCanvas::viewChanged, this, &ReaderWindow::refreshOverlays);
    connect(commentButton_, &QToolButton::clicked, this, &ReaderWindow::startComment);
    connect(noteClose_, &QToolButton::clicked, this, &ReaderWindow::closeNote);

    auto *openShortcut = new QShortcut(QKeySequence::Open, this);
    connect(openShortcut, &QShortcut::activated, this, &ReaderWindow::choosePdf);
    auto *fitShortcut = new QShortcut(QKeySequence(Qt::CTRL | Qt::Key_1), this);
    connect(fitShortcut, &QShortcut::activated, canvas_, &PdfCanvas::fitWidth);
    auto *backShortcut = new QShortcut(this);
    backShortcut->setKeys({QKeySequence(Qt::ALT | Qt::Key_Left), QKeySequence(Qt::CTRL | Qt::Key_BracketLeft)});
    backShortcut->setEnabled(false);
    backShortcut->setAutoRepeat(false);
    connect(backShortcut, &QShortcut::activated, canvas_, &PdfCanvas::goBack);
    auto *forwardShortcut = new QShortcut(this);
    forwardShortcut->setKeys({QKeySequence(Qt::ALT | Qt::Key_Right), QKeySequence(Qt::CTRL | Qt::Key_BracketRight)});
    forwardShortcut->setEnabled(false);
    forwardShortcut->setAutoRepeat(false);
    connect(forwardShortcut, &QShortcut::activated, canvas_, &PdfCanvas::goForward);
    connect(canvas_, &PdfCanvas::navigationHistoryChanged, this, [this, navigation, backShortcut, forwardShortcut]
            (bool back, bool forward) {
        navigationBack_->setEnabled(back);
        navigationForward_->setEnabled(forward);
        backShortcut->setEnabled(back);
        forwardShortcut->setEnabled(forward);
        navigation->setVisible(back || forward);
        updateToolbarLayout();
    });
    auto *copyShortcut = new QShortcut(QKeySequence::Copy, canvas_);
    copyShortcut->setContext(Qt::WidgetShortcut);
    connect(copyShortcut, &QShortcut::activated, this, &ReaderWindow::copySelection);
    auto *dismissShortcut = new QShortcut(QKeySequence(Qt::Key_Escape), this);
    connect(dismissShortcut, &QShortcut::activated, this, [this] {
        closeNote();
        canvas_->clearSelection();
    });

    const Qt::ColorScheme scheme = QApplication::styleHints()->colorScheme();
    applySystemTheme(scheme);
    setPdfDarkMode(scheme == Qt::ColorScheme::Dark);
    updateAvailability(0);
    auto settings = readerSettings();
    restoreGeometry(settings.value(QStringLiteral("windowGeometry")).toByteArray());
    pdfBackground_ = lyx::frontend::readPdfBackgroundSettings(settings);
    canvas_->setDarkPaperColor(lyx::frontend::pdfBackgroundColor(pdfBackground_));
}

ReaderWindow::~ReaderWindow()
{
    canvas_->setAnnotations(nullptr);
    canvas_->setDocument(nullptr);
}

void ReaderWindow::closeEvent(QCloseEvent *event)
{
    QMainWindow::closeEvent(event);
    if (event->isAccepted())
        readerSettings().setValue(QStringLiteral("windowGeometry"), saveGeometry());
}

void ReaderWindow::resizeEvent(QResizeEvent *event)
{
    QMainWindow::resizeEvent(event);
    updateToolbarLayout();
}

void ReaderWindow::updateToolbarLayout()
{
    if (!toolbarLayout_)
        return;
    const QMargins margins = toolbarLayout_->contentsMargins();
    const int needed = documentControls_->sizeHint().width() + previewControls_->sizeHint().width()
        + toolbarLayout_->spacing() + margins.left() + margins.right();
    toolbarLayout_->setDirection(width() >= needed ? QBoxLayout::LeftToRight : QBoxLayout::TopToBottom);
}

void ReaderWindow::choosePdf()
{
    const QString path = QFileDialog::getOpenFileName(this, tr("Open PDF"), {}, tr("PDF documents (*.pdf)"));
    if (!path.isEmpty())
        openPdf(path);
}

void ReaderWindow::savePdf()
{
    if (!document_ || !annotationsAvailable_)
        return;

    bool sourceReleased = false;
    QString error;
    QApplication::setOverrideCursor(Qt::WaitCursor);
    const auto result = annotations_.savePdf(document_->pageCount(), [this, &sourceReleased] {
        canvas_->closeDocumentSource();
        // Qt 6.8 retains its owned QFile after QPdfDocument::close(). Windows needs it released.
        document_.reset();
        sourceReleased = true;
    }, &error);
    if (sourceReleased) {
        document_ = std::make_unique<QPdfDocument>();
        if (document_->load(documentPath_) != QPdfDocument::Error::None
            || document_->status() != QPdfDocument::Status::Ready) {
            QApplication::restoreOverrideCursor();
            closeNote();
            canvas_->setAnnotations(nullptr);
            canvas_->setDocument(nullptr);
            workArea_->setCurrentWidget(emptyOpen_->parentWidget());
            updateAvailability(0);
            annotationsAvailable_ = false;
            document_.reset();
            setWindowTitle(tr("SuperLyX PDF Reader"));
            QMessageBox::warning(this, tr("Save PDF"), error.isEmpty()
                ? tr("The highlights were saved. Reopen the PDF to continue.")
                : tr("%1\n\nThe PDF could not be reopened.").arg(error));
            return;
        }
        if (result == PdfAnnotationStore::PdfSaveResult::SourceChanged) {
            annotationsAvailable_ = false;
            closeNote();
            canvas_->setAnnotations(nullptr);
            canvas_->setDocument(document_.get(), documentPath_);
            updateAvailability(canvas_->pageCount());
        } else {
            canvas_->reopenDocumentSource(document_.get(), documentPath_);
        }
    }
    QApplication::restoreOverrideCursor();
    if (result == PdfAnnotationStore::PdfSaveResult::Failed
        || result == PdfAnnotationStore::PdfSaveResult::SourceChanged) {
        QMessageBox::warning(this, tr("Save PDF"), error);
        return;
    }

    canvas_->setAnnotations(&annotations_.annotations());
    refreshOverlays();
    QToolTip::showText(saveButton_->mapToGlobal(QPoint(0, saveButton_->height())),
        result == PdfAnnotationStore::PdfSaveResult::Saved ? tr("Highlights saved to the PDF.")
                                                          : tr("The PDF has no unsaved highlights."),
        saveButton_);
}

void ReaderWindow::printPdf()
{
    const QPointer<QPdfDocument> document(document_.get());
    if (!document || document->pageCount() == 0)
        return;

    QPrinter printer(QPrinter::HighResolution);
    if (printer.outputFormat() != QPrinter::NativeFormat || !printer.isValid()) {
        QMessageBox::warning(this, tr("Print PDF"), tr("No printer is available."));
        return;
    }
    printer.setDocName(documentName_);
    const int currentPage = canvas_->currentPage();
    QPrintDialog dialog(&printer, this);
    dialog.setMinMax(1, document->pageCount());
    dialog.setFromTo(1, document->pageCount());
    dialog.setOption(QPrintDialog::PrintCurrentPage);
    dialog.setOption(QPrintDialog::PrintSelection, false);
    if (dialog.exec() != QDialog::Accepted || !document)
        return;

    QApplication::setOverrideCursor(Qt::WaitCursor);
    const bool printed = printPdfDocument(*document, printer, currentPage);
    QApplication::restoreOverrideCursor();
    if (!printed)
        QMessageBox::warning(this, tr("Print PDF"), tr("Could not finish printing the PDF."));
}

bool ReaderWindow::openPdf(const QString &path)
{
    const QFileInfo info(path);
    const QString canonicalPath = info.canonicalFilePath();
    const QString sourcePath = canonicalPath.isEmpty() ? info.absoluteFilePath() : canonicalPath;
    auto candidate = std::make_unique<QPdfDocument>();
    QString password;
    QPdfDocument::Error error = candidate->load(sourcePath);
    while (error == QPdfDocument::Error::IncorrectPassword) {
        bool accepted = false;
        password = QInputDialog::getText(this, tr("PDF password"),
            tr("Enter the password for %1.").arg(info.fileName()), QLineEdit::Password, {}, &accepted);
        if (!accepted)
            return false;
        candidate = std::make_unique<QPdfDocument>();
        candidate->setPassword(password);
        error = candidate->load(sourcePath);
    }
    if (error != QPdfDocument::Error::None || candidate->status() != QPdfDocument::Status::Ready
        || candidate->pageCount() == 0) {
        QMessageBox::warning(this, tr("Open PDF"), errorText(error));
        return false;
    }

    closeNote();
    canvas_->setAnnotations(nullptr);
    workArea_->setCurrentWidget(canvas_);
    canvas_->setDocument(candidate.get(), sourcePath, password);
    document_ = std::move(candidate);
    documentPath_ = sourcePath;
    documentDirectory_ = info.absolutePath();
    documentName_ = info.fileName();
    if (canvas_->zoom() > 1.25)
        canvas_->setZoom(1.25);
    setWindowTitle(tr("%1 — SuperLyX PDF Reader").arg(documentName_));
    updateAvailability(canvas_->pageCount());
    canvas_->setFocus();

    QString annotationMessage;
    annotationsAvailable_ = annotations_.open(sourcePath, &annotationMessage);
    saveButton_->setEnabled(annotationsAvailable_);
    if (annotationsAvailable_)
        canvas_->setAnnotations(&annotations_.annotations());
    else
        annotationError(annotationMessage);
    return true;
}

bool ReaderWindow::nativeEvent(const QByteArray &eventType, void *message, qintptr *result)
{
#ifdef Q_OS_WIN
    if (eventType == "windows_generic_MSG" && canvas_ && canvas_->pageCount() > 0) {
        const auto *wheel = static_cast<const MSG *>(message);
        if (wheel->message == WM_MOUSEWHEEL) {
            const auto keys = GET_KEYSTATE_WPARAM(wheel->wParam);
            auto modifiers = QApplication::queryKeyboardModifiers();
            const bool messageControl = (keys & MK_CONTROL) && !modifiers.testFlag(Qt::ControlModifier);
            // Qt reports Alt+WM_MOUSEWHEEL as horizontal and reads Control from the keyboard.
            // Forward the original vertical axis and keep Control supplied only by a touchpad.
            if (modifiers.testFlag(Qt::AltModifier) || messageControl) {
                POINT point{GET_X_LPARAM(wheel->lParam), GET_Y_LPARAM(wheel->lParam)};
                if (windowHandle() && ScreenToClient(wheel->hwnd, &point)) {
                    QWidget *viewport = canvas_->viewport();
                    const QPointF logicalPoint = QPointF(point.x, point.y) / windowHandle()->devicePixelRatio();
                    const QPointF anchor = viewport->mapFrom(this, logicalPoint);
                    if (QRectF(viewport->rect()).contains(anchor)) {
                        modifiers |= messageControl ? Qt::ControlModifier : Qt::NoModifier;
                        if (keys & MK_SHIFT)
                            modifiers |= Qt::ShiftModifier;
                        QWheelEvent vertical(anchor, viewport->mapToGlobal(anchor), {},
                                             QPoint(0, GET_WHEEL_DELTA_WPARAM(wheel->wParam)),
                                             Qt::NoButton, modifiers, Qt::NoScrollPhase, false);
                        QApplication::sendEvent(viewport, &vertical);
                        *result = 0;
                        return true;
                    }
                }
            }
        }
    }
#endif
    return QMainWindow::nativeEvent(eventType, message, result);
}

void ReaderWindow::dragEnterEvent(QDragEnterEvent *event)
{
    const auto urls = event->mimeData()->urls();
    if (urls.size() == 1 && isPdfUrl(urls.first()))
        event->acceptProposedAction();
}

void ReaderWindow::dropEvent(QDropEvent *event)
{
    const auto urls = event->mimeData()->urls();
    if (urls.size() == 1 && isPdfUrl(urls.first()) && openPdf(urls.first().toLocalFile()))
        event->acceptProposedAction();
}

void ReaderWindow::mouseReleaseEvent(QMouseEvent *event)
{
    if (event->button() == Qt::BackButton)
        canvas_->goBack();
    else if (event->button() == Qt::ForwardButton)
        canvas_->goForward();
    else {
        QMainWindow::mouseReleaseEvent(event);
        return;
    }
    event->accept();
}

void ReaderWindow::resetPageNumber()
{
    const int pages = canvas_->pageCount();
    pageNumber_->setText(pages ? QString::number(canvas_->currentPage() + 1) : QString());
    previousPage_->setEnabled(pages && canvas_->currentPage() > 0);
    nextPage_->setEnabled(pages && canvas_->currentPage() + 1 < pages);
}

void ReaderWindow::updateAvailability(int pages)
{
    auto *validator = const_cast<QIntValidator *>(static_cast<const QIntValidator *>(pageNumber_->validator()));
    validator->setTop(qMax(1, pages));
    pageNumber_->setEnabled(pages > 0);
    pageTotal_->setText(pages ? tr("/ %1").arg(pages) : QStringLiteral("/ –"));
    zoomOut_->setEnabled(pages > 0);
    zoomIn_->setEnabled(pages > 0);
    zoomBox_->setEnabled(pages > 0);
    fitWidth_->setEnabled(pages > 0);
    saveButton_->setEnabled(pages > 0 && annotationsAvailable_);
    openFolderButton_->setEnabled(pages > 0);
    printButton_->setEnabled(pages > 0);
    resetPageNumber();
    updateZoomControl(canvas_->zoom(), canvas_->isFitted());
}

void ReaderWindow::updateZoomControl(qreal zoom, bool fitted)
{
    const QSignalBlocker hold(zoomBox_);
    zoomBox_->setItemText(0, QStringLiteral("%1%").arg(qRound(zoom * 100)));
    zoomBox_->setCurrentIndex(0);
    fitWidth_->setChecked(fitted && canvas_->pageCount() > 0);
}

void ReaderWindow::stepZoom(bool increase)
{
    const qreal current = canvas_->zoom() * 100;
    if (increase) {
        const auto next = std::upper_bound(zoomLevels.begin(), zoomLevels.end(), current + 0.01);
        if (next != zoomLevels.end())
            canvas_->setZoom(*next / 100.0);
    } else {
        const auto next = std::lower_bound(zoomLevels.begin(), zoomLevels.end(), current - 0.01);
        if (next != zoomLevels.begin())
            canvas_->setZoom(*(next - 1) / 100.0);
    }
}

void ReaderWindow::refreshControlIcons()
{
    const QColor ink = palette().color(QPalette::WindowText);
    for (const auto [button, symbol] : std::array{
             std::pair{openButton_, Symbol::Folder}, std::pair{saveButton_, Symbol::Save},
             std::pair{openFolderButton_, Symbol::OpenFolder},
             std::pair{printButton_, Symbol::Print}, std::pair{previousPage_, Symbol::Previous},
             std::pair{navigationBack_, Symbol::Back}, std::pair{navigationForward_, Symbol::Forward},
             std::pair{nextPage_, Symbol::Next}, std::pair{zoomOut_, Symbol::Minus},
             std::pair{zoomIn_, Symbol::Plus}, std::pair{fitWidth_, Symbol::Fit},
             std::pair{settingsButton_, Symbol::Settings}, std::pair{commentButton_, Symbol::Comment},
             std::pair{noteClose_, Symbol::Close}}) {
        button->setIcon(icon(symbol, ink));
    }
    for (int index = 0; index < int(pageLayoutSymbols.size()); ++index)
        pageLayouts_->button(index + 1)->setIcon(icon(pageLayoutSymbols[index], ink));
    emptyOpen_->setIcon(icon(Symbol::File, QColor(Qt::white)));
    updatePdfThemeButton();
}

void ReaderWindow::setPdfDarkMode(bool dark)
{
    canvas_->setDarkMode(dark);
    pdfThemeButton_->setChecked(dark);
    updatePdfThemeButton();
}

void ReaderWindow::openReaderSettings()
{
    lyx::frontend::PdfPaperSettingsDialog dialog(pdfBackground_, this);
    dialog.setBackgroundPreviewHandler([this](const QColor &color) { canvas_->setDarkPaperColor(color); });
    if (dialog.exec() == QDialog::Accepted) {
        pdfBackground_ = dialog.backgroundSettings();
        auto settings = readerSettings();
        lyx::frontend::writePdfBackgroundSettings(settings, pdfBackground_);
    }
    canvas_->setDarkPaperColor(lyx::frontend::pdfBackgroundColor(pdfBackground_));
}

void ReaderWindow::updatePdfThemeButton()
{
    const bool dark = pdfThemeButton_->isChecked();
    pdfThemeButton_->setIcon(icon(dark ? Symbol::Sun : Symbol::Moon, palette().color(QPalette::WindowText)));
    pdfThemeButton_->setToolTip(dark ? tr("Switch to light PDF preview") : tr("Switch to dark PDF preview"));
}

void ReaderWindow::applySystemTheme(Qt::ColorScheme scheme)
{
    const bool dark = scheme == Qt::ColorScheme::Dark;
    QPalette colors = QApplication::palette();
    const QColor canvasBackground = dark ? QColor(31, 31, 31) : QColor(QStringLiteral("#e2e6ec"));
    const QColor ink = dark ? QColor(QStringLiteral("#f1f3f6")) : QColor(QStringLiteral("#222830"));
    colors.setColor(QPalette::Window, canvasBackground);
    colors.setColor(QPalette::WindowText, ink);
    colors.setColor(QPalette::Text, ink);
    colors.setColor(QPalette::Base, dark ? QColor(QStringLiteral("#242529")) : QColor(Qt::white));
    colors.setColor(QPalette::ButtonText, ink);
    colors.setColor(QPalette::Button, dark ? QColor(QStringLiteral("#2c2e32")) : QColor(QStringLiteral("#f8f9fb")));
    setStyleSheet(QString::fromLatin1(R"(
        #toolbar { background: @toolbar; border-bottom: 1px solid @border; }
        #annotationFooter { background: @toolbar; border-top: 1px solid @border; }
        #toolSeparator { background: @border; }
        QToolButton, QPushButton, QLineEdit, QComboBox {
            color: @ink; background: @button; border: 1px solid @border; border-radius: 5px;
        }
        QToolButton { padding: 0 6px; }
        QToolButton[plain="true"] { background: transparent; border-color: transparent; }
        QToolButton:hover, QPushButton:hover { background: @hover; border-color: @border; }
        QToolButton[plain="true"]:hover { background: @hover; border-color: @border; }
        QToolButton:checked, QToolButton:pressed { background: @active; border-color: @accentBorder; }
        QToolButton:focus, QPushButton:focus, QLineEdit:focus, QComboBox:focus,
        QPlainTextEdit:focus { border-color: @accentBorder; }
        QToolButton:disabled, QLineEdit:disabled, QComboBox:disabled { color: @disabled; }
        QComboBox { padding-left: 8px; }
        QComboBox::drop-down { border: 0; width: 23px; }
        QComboBox::down-arrow { width: 0; height: 0; }
        #openPdf, #fitWidth { padding: 0 10px; }
        #pageTotal { min-width: 28px; color: @ink; }
        #emptyState { background: @canvas; }
        #emptyOpen, QPushButton[primary="true"] {
            color: white; background: #2868c9; border: 1px solid #2868c9; padding: 4px 12px;
        }
        #emptyOpen:hover, QPushButton[primary="true"]:hover { background: #235cb2; }
        #emptyOpen:focus, QPushButton[primary="true"]:focus { border-color: white; }
        #selectionBar { background: @popup; border: 1px solid @border; border-radius: 7px; }
        #noteCard { background: @note; border: 1px solid @noteBorder; border-radius: 7px; }
        #noteHeading { color: @ink; font-weight: 600; }
        #commentText, #commentEditor { color: @ink; background: @edit; border: 1px solid @border; border-radius: 5px; }
        #noteCard QPushButton { padding: 3px 7px; min-height: 20px; }
        QScrollBar:vertical { background: @track; width: 11px; margin: 0; }
        QScrollBar:horizontal { background: @track; height: 11px; margin: 0; }
        QScrollBar::handle:vertical { background: @thumb; min-height: 29px; border-radius: 4px; margin: 1px 2px; }
        QScrollBar::handle:horizontal { background: @thumb; min-width: 29px; border-radius: 4px; margin: 2px 1px; }
        QScrollBar::add-line, QScrollBar::sub-line { background: none; border: none; width: 0; height: 0; }
        QScrollBar::add-page, QScrollBar::sub-page { background: none; }
    )").replace(QStringLiteral("@accentBorder"), dark ? QStringLiteral("#648bc3") : QStringLiteral("#a5c2e9"))
        .replace(QStringLiteral("@noteBorder"), dark ? QStringLiteral("#72664b") : QStringLiteral("#d7b663"))
        .replace(QStringLiteral("@toolbar"), dark ? QStringLiteral("#28292b") : QStringLiteral("#f3f5f8"))
        .replace(QStringLiteral("@border"), dark ? QStringLiteral("#555860") : QStringLiteral("#cdd3db"))
        .replace(QStringLiteral("@button"), dark ? QStringLiteral("#303135") : QStringLiteral("#fafbfd"))
        .replace(QStringLiteral("@hover"), dark ? QStringLiteral("#414650") : QStringLiteral("#e8edf4"))
        .replace(QStringLiteral("@active"), dark ? QStringLiteral("#3b4a61") : QStringLiteral("#e1edfc"))
        .replace(QStringLiteral("@disabled"), dark ? QStringLiteral("#9b9fa7") : QStringLiteral("#7f8794"))
        .replace(QStringLiteral("@track"), dark ? QStringLiteral("#232426") : QStringLiteral("#e7eaf0"))
        .replace(QStringLiteral("@thumb"), dark ? QStringLiteral("#565960") : QStringLiteral("#aeb6c2"))
        .replace(QStringLiteral("@popup"), dark ? QStringLiteral("#34363a") : QStringLiteral("#fafbfd"))
        .replace(QStringLiteral("@note"), dark ? QStringLiteral("#343331") : QStringLiteral("#fff8df"))
        .replace(QStringLiteral("@edit"), dark ? QStringLiteral("#262626") : QStringLiteral("#fffdf3"))
        .replace(QStringLiteral("@canvas"), canvasBackground.name())
        .replace(QStringLiteral("@ink"), ink.name()));
    setPalette(colors);
    canvas_->setPalette(colors);
    refreshControlIcons();
    updateToolbarLayout();
    refreshOverlays();
}

void ReaderWindow::copySelection()
{
    QStringList text;
    for (const auto &range : canvas_->selectedText())
        text.append(range.selection.text());
    if (!text.isEmpty())
        QApplication::clipboard()->setText(text.join(QStringLiteral("\n")));
}

void ReaderWindow::showSelectionMenu(QPoint position)
{
    QMenu menu(this);
    menu.addAction(tr("Copy"), this, &ReaderWindow::copySelection);
    if (annotationsAvailable_) {
        auto *highlight = menu.addMenu(tr("Highlight"));
        for (const HighlightColor &color : colors) {
            const QColor value(QString::fromLatin1(color.value));
            QIcon const swatch = lyx::frontend::solidColorIcon(QSize(14, 14), value);
            QAction *action = highlight->addAction(swatch, tr(color.name));
            connect(action, &QAction::triggered, this, [this, value] { addHighlight(value); });
        }
        menu.addAction(tr("Add comment"), this, &ReaderWindow::startComment);
    }
    menu.exec(position);
}

void ReaderWindow::addHighlight(const QColor &color)
{
    if (!annotationsAvailable_)
        return;
    QList<PdfAnnotation> additions;
    for (const auto &range : canvas_->selectedText())
        additions.append(makeAnnotation(range, color));
    if (additions.isEmpty())
        return;
    QString error;
    if (!annotations_.addMany(std::move(additions), &error)) {
        annotationError(error);
        return;
    }
    canvas_->setAnnotations(&annotations_.annotations());
    canvas_->clearSelection();
    canvas_->setFocus();
}

void ReaderWindow::startComment()
{
    if (!annotationsAvailable_)
        return;
    const auto selection = canvas_->selectedText();
    if (selection.isEmpty())
        return;
    note_ = makeAnnotation(selection.first(), QColor(QString::fromLatin1(colors.front().value)));
    note_->highlight = false;
    showNote(true);
}

void ReaderWindow::openAnnotation(const QString &id)
{
    const auto &items = annotations_.annotations();
    const auto found = std::find_if(items.begin(), items.end(), [&id](const PdfAnnotation &item) { return item.id == id; });
    if (found == items.end())
        return;
    note_ = *found;
    canvas_->setActiveAnnotation(id);
    showNote(false);
}

void ReaderWindow::showNote(bool editing)
{
    if (!note_)
        return;
    while (QLayoutItem *old = noteBody_->takeAt(0)) {
        if (QWidget *widget = old->widget()) {
            widget->hide();
            widget->deleteLater();
        }
        if (QLayout *buttons = old->layout()) {
            while (QLayoutItem *item = buttons->takeAt(0)) {
                if (QWidget *widget = item->widget()) {
                    widget->hide();
                    widget->deleteLater();
                }
                delete item;
            }
        }
        delete old;
    }
    noteEditor_ = nullptr;
    noteHeading_->setText(editing ? tr("Comment") : (note_->comment.isEmpty() ? tr("Highlight") : tr("Comment")));
    if (editing || !note_->comment.isEmpty()) {
        noteEditor_ = new QPlainTextEdit(note_->comment, noteCard_);
        noteEditor_->setObjectName(editing ? QStringLiteral("commentEditor") : QStringLiteral("commentText"));
        noteEditor_->setAccessibleName(tr("Comment"));
        noteEditor_->setReadOnly(!editing);
        noteEditor_->setFixedHeight(editing || note_->comment.size() > 100 ? 97 : 54);
        noteBody_->addWidget(noteEditor_);
        noteEditor_->show();
    }
    auto *buttons = new QHBoxLayout;
    if (!editing) {
        auto *remove = new QPushButton(tr("Delete"), noteCard_);
        remove->setObjectName(QStringLiteral("deleteAnnotation"));
        connect(remove, &QPushButton::clicked, this, &ReaderWindow::deleteAnnotation);
        buttons->addWidget(remove);
        remove->show();
    }
    buttons->addStretch();
    auto *action = new QPushButton(editing ? tr("Save") : (note_->comment.isEmpty() ? tr("Add comment") : tr("Edit")),
                                   noteCard_);
    action->setObjectName(editing ? QStringLiteral("saveComment") : QStringLiteral("editComment"));
    action->setProperty("primary", editing);
    buttons->addWidget(action);
    noteBody_->addLayout(buttons);
    action->show();
    if (editing) {
        action->setEnabled(!note_->comment.trimmed().isEmpty());
        connect(action, &QPushButton::clicked, this, &ReaderWindow::saveComment);
        connect(noteEditor_, &QPlainTextEdit::textChanged, action, [this, action] {
            action->setEnabled(!noteEditor_->toPlainText().trimmed().isEmpty());
        });
    } else {
        connect(action, &QPushButton::clicked, this, [this] { showNote(true); });
    }
    noteBody_->invalidate();
    noteCard_->layout()->activate();
    refreshOverlays();
    if (editing && noteEditor_->isVisible())
        noteEditor_->setFocus();
}

void ReaderWindow::saveComment()
{
    if (!note_ || !noteEditor_)
        return;
    PdfAnnotation updated = *note_;
    updated.comment = noteEditor_->toPlainText().trimmed();
    if (updated.comment.isEmpty())
        return;
    if (updated.id.isEmpty())
        updated.id = QUuid::createUuid().toString(QUuid::WithoutBraces);
    QString error;
    const bool saved = note_->id.isEmpty() ? annotations_.add(updated, &error) : annotations_.update(updated, &error);
    if (!saved) {
        annotationError(error);
        return;
    }
    note_ = std::move(updated);
    canvas_->setAnnotations(&annotations_.annotations());
    canvas_->clearSelection();
    canvas_->setActiveAnnotation(note_->id);
    showNote(false);
}

void ReaderWindow::deleteAnnotation()
{
    if (!note_ || note_->id.isEmpty())
        return;
    QString error;
    if (!annotations_.remove(note_->id, &error)) {
        annotationError(error);
        return;
    }
    canvas_->setAnnotations(&annotations_.annotations());
    closeNote();
}

void ReaderWindow::closeNote()
{
    note_.reset();
    noteCard_->hide();
    canvas_->setActiveAnnotation({});
    refreshOverlays();
}

void ReaderWindow::refreshOverlays()
{
    QWidget *widget = nullptr;
    if (note_)
        widget = noteCard_;
    else if (selectionReady_ && annotationsAvailable_)
        widget = selectionBar_;

    QWidget *view = canvas_->viewport();
    for (QWidget *overlay : {selectionBar_, noteCard_}) {
        if (overlay == widget)
            continue;
        overlay->hide();
        if (overlay->parentWidget() == annotationFooter_)
            overlay->setParent(view);
    }
    // Keep an active panel in the footer until it is dismissed to avoid resizing the page on scroll.
    if (widget && widget->parentWidget() == annotationFooter_)
        return;
    annotationFooter_->hide();
    if (!widget)
        return;

    QRect bounds = canvas_->visibleSelectionBounds();
    if (note_) {
        const QRect annotated = canvas_->visibleAnnotationBounds(*note_);
        bounds = annotated.isValid() || note_->id.isEmpty() ? bounds.united(annotated) : QRect();
    }
    if (!bounds.isValid()) {
        widget->hide();
        return;
    }

    constexpr int gap = 6;
    const QRect viewport = view->rect().adjusted(5, 5, -5, -5);
    widget->adjustSize();
    const int width = widget->width();
    const int height = widget->height();
    const int above = bounds.top() - height - gap;
    const int y = above >= viewport.top() ? above : bounds.bottom() + 1 + gap;
    if (width > viewport.width() || y + height - 1 > viewport.bottom()) {
        QWidget *focused = QApplication::focusWidget();
        const bool restoreFocus = focused && widget->isAncestorOf(focused);
        annotationFooter_->layout()->addWidget(widget);
        annotationFooter_->layout()->setAlignment(widget, Qt::AlignHCenter);
        widget->show();
        annotationFooter_->show();
        if (restoreFocus)
            focused->setFocus();
        return;
    }

    const int x = qBound(viewport.left(), bounds.center().x() - width / 2, viewport.right() - width + 1);
    widget->move(x, y);
    widget->show();
    widget->raise();
}

void ReaderWindow::annotationError(const QString &error)
{
    QMessageBox::warning(this, tr("PDF annotations"), error);
}

} // namespace pdfreader

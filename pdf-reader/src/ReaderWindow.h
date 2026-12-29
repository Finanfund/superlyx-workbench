#pragma once

#include "PdfAnnotations.h"
#include "PdfPaperSettings.h"

#include <QMainWindow>

#include <memory>
#include <optional>

class QBoxLayout;
class QButtonGroup;
class QComboBox;
class QLabel;
class QLineEdit;
class QPdfDocument;
class QPlainTextEdit;
class QPushButton;
class QStackedWidget;
class QToolButton;
class QVBoxLayout;

namespace pdfreader {

class PdfCanvas;

class ReaderWindow final : public QMainWindow
{
    Q_OBJECT

public:
    explicit ReaderWindow(QWidget *parent = nullptr);
    ~ReaderWindow() override;
    bool openPdf(const QString &path);

protected:
    void closeEvent(QCloseEvent *event) override;
    void resizeEvent(QResizeEvent *event) override;
    bool nativeEvent(const QByteArray &eventType, void *message, qintptr *result) override;
    void dragEnterEvent(QDragEnterEvent *event) override;
    void dropEvent(QDropEvent *event) override;
    void mouseReleaseEvent(QMouseEvent *event) override;

private:
    void choosePdf();
    void savePdf();
    void printPdf();
    void resetPageNumber();
    void updateZoomControl(qreal zoom, bool fitted);
    void stepZoom(bool increase);
    void setPdfDarkMode(bool dark);
    void openReaderSettings();
    void updatePdfThemeButton();
    void applySystemTheme(Qt::ColorScheme scheme);
    void updateToolbarLayout();
    void refreshControlIcons();
    void updateAvailability(int pages);
    void copySelection();
    void showSelectionMenu(QPoint position);
    void addHighlight(const QColor &color);
    void startComment();
    void openAnnotation(const QString &id);
    void showNote(bool editing);
    void saveComment();
    void deleteAnnotation();
    void closeNote();
    void refreshOverlays();
    void annotationError(const QString &error);

    std::unique_ptr<QPdfDocument> document_;
    QString documentPath_;
    QString documentDirectory_;
    QString documentName_;
    PdfAnnotationStore annotations_;
    lyx::frontend::PdfBackgroundSettings pdfBackground_;
    PdfCanvas *canvas_ = nullptr;
    QStackedWidget *workArea_;
    QBoxLayout *toolbarLayout_ = nullptr;
    QWidget *documentControls_;
    QWidget *previewControls_;
    QToolButton *openButton_;
    QToolButton *saveButton_;
    QToolButton *openFolderButton_;
    QToolButton *printButton_;
    QToolButton *navigationBack_;
    QToolButton *navigationForward_;
    QToolButton *previousPage_;
    QToolButton *nextPage_;
    QLineEdit *pageNumber_;
    QLabel *pageTotal_;
    QToolButton *zoomOut_;
    QToolButton *zoomIn_;
    QComboBox *zoomBox_;
    QToolButton *fitWidth_;
    QButtonGroup *pageLayouts_;
    QToolButton *pdfThemeButton_;
    QToolButton *settingsButton_;
    QPushButton *emptyOpen_;
    QWidget *annotationFooter_;
    QWidget *selectionBar_;
    QToolButton *commentButton_;
    QWidget *noteCard_;
    QToolButton *noteClose_;
    QVBoxLayout *noteBody_;
    QPlainTextEdit *noteEditor_ = nullptr;
    QLabel *noteHeading_;
    std::optional<PdfAnnotation> note_;
    bool selectionReady_ = false;
    bool annotationsAvailable_ = false;
};

} // namespace pdfreader

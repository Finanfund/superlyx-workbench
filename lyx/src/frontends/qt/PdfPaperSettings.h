// -*- C++ -*-
#ifndef LYX_PDF_PAPER_SETTINGS_H
#define LYX_PDF_PAPER_SETTINGS_H

#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)

#include <QColor>
#include <QDialog>
#include <QString>
#include <QTimer>

#include <functional>
#include <utility>

class QButtonGroup;
class QLabel;
class QSettings;
class QSlider;

namespace lyx {
namespace frontend {

struct PdfBackgroundSettings {
    QString presetId = QStringLiteral("graphite");
    int lightness = -1;
    int saturation = -1;
};

PdfBackgroundSettings readPdfBackgroundSettings(const QSettings &settings);
void writePdfBackgroundSettings(QSettings &settings, const PdfBackgroundSettings &paper);
QColor pdfBackgroundColor(const PdfBackgroundSettings &settings);

class PdfPaperSettingsDialog final : public QDialog
{
public:
    explicit PdfPaperSettingsDialog(const PdfBackgroundSettings &settings, QWidget *parent = nullptr);
    PdfBackgroundSettings backgroundSettings() const { return settings_; }

    void setBackgroundPreviewHandler(std::function<void(const QColor &)> handler)
    {
        previewHandler_ = std::move(handler);
    }

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void setBackgroundSettings(const PdfBackgroundSettings &settings);
    void applyTheme(const QPalette &colors);
    void updatePreview();

    class PaperPreview;
    PdfBackgroundSettings settings_;
    QColor previewColor_;
    QTimer previewTimer_;
    std::function<void(const QColor &)> previewHandler_;
    QButtonGroup *presets_;
    QSlider *lightness_;
    QSlider *saturation_;
    QLabel *lightnessValue_;
    QLabel *saturationValue_;
    QLabel *hexValue_;
    PaperPreview *preview_;
};

} // namespace frontend
} // namespace lyx

#endif
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

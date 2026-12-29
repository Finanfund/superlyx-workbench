// -*- C++ -*-

#include "PdfPaperSettings.h"

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)

#include "PdfPreviewColors.h"

#ifdef SUPERLYX_PDF_READER_BUILD
#include <QCoreApplication>
#else
#include "qt_i18n.h"
#include "support/gettext.h"
#endif

#include <QButtonGroup>
#include <QDialogButtonBox>
#include <QEvent>
#include <QFontDatabase>
#include <QGridLayout>
#include <QLabel>
#include <QPainter>
#include <QPushButton>
#include <QSettings>
#include <QSignalBlocker>
#include <QSlider>
#include <QToolButton>
#include <QVBoxLayout>

#include <algorithm>
#include <array>

namespace lyx {
namespace frontend {
namespace {

#ifdef SUPERLYX_PDF_READER_BUILD
QString qt_(const char *text)
{
    return QCoreApplication::translate("pdfreader::ReaderSettingsDialog", text);
}
#define N_(text) QT_TRANSLATE_NOOP("pdfreader::ReaderSettingsDialog", text)
#endif

constexpr int minimumLightness = 6;
constexpr int maximumLightness = 26;
constexpr qreal neutralPresetHue = 214.0 / 360;
constexpr QSize swatchSize(60, 25);

struct PaperPreset {
    const char *id;
    const char *name;
    QRgb color;
};

constexpr std::array presets{
    PaperPreset{"graphite", N_("Graphite"), pdfDarkPaper},
    PaperPreset{"nord", N_("Nord"), 0xff2e3440},
    PaperPreset{"ocean", N_("Ocean"), 0xff002b36},
    PaperPreset{"forest", N_("Forest"), 0xff25342e},
    PaperPreset{"violet", N_("Violet"), 0xff1e1e2e},
    PaperPreset{"rose", N_("Rose"), 0xff33262d},
    PaperPreset{"cocoa", N_("Cocoa"), 0xff362c24},
};

int presetIndex(const QString &id)
{
    const auto match = std::find_if(presets.cbegin(), presets.cend(), [&id](const PaperPreset &preset) {
        return id == QLatin1StringView(preset.id);
    });
    return match == presets.cend() ? 0 : int(match - presets.cbegin());
}

QIcon swatchIcon(const QColor &color)
{
    QPixmap swatch(swatchSize * 2);
    swatch.setDevicePixelRatio(2);
    swatch.fill(Qt::transparent);
    QPainter painter(&swatch);
    painter.setRenderHint(QPainter::Antialiasing);
    painter.setPen(QColor(255, 255, 255, 65));
    painter.setBrush(color);
    painter.drawRoundedRect(QRectF(QPointF(), swatchSize).adjusted(0.5, 0.5, -0.5, -0.5), 4, 4);
    return QIcon(swatch);
}

QLabel *heading(const QString &text, QWidget *parent, bool large = false)
{
    auto *label = new QLabel(text, parent);
    QFont font = label->font();
    font.setWeight(large ? QFont::DemiBold : QFont::Medium);
    if (large)
        font.setPointSizeF(font.pointSizeF() + 5);
    label->setFont(font);
    return label;
}

PdfBackgroundSettings normalizePdfBackgroundSettings(const PdfBackgroundSettings &settings)
{
    return {
        QString::fromLatin1(presets[presetIndex(settings.presetId)].id),
        settings.lightness < 0 ? -1 : qBound(minimumLightness, settings.lightness, maximumLightness),
        settings.saturation < 0 ? -1 : qMin(100, settings.saturation),
    };
}

} // namespace

PdfBackgroundSettings readPdfBackgroundSettings(const QSettings &settings)
{
    return normalizePdfBackgroundSettings({
        settings.value(QStringLiteral("darkPdfPaper/preset"), QStringLiteral("graphite")).toString(),
        settings.value(QStringLiteral("darkPdfPaper/lightness"), -1).toInt(),
        settings.value(QStringLiteral("darkPdfPaper/saturation"), -1).toInt(),
    });
}

void writePdfBackgroundSettings(QSettings &settings, const PdfBackgroundSettings &paper)
{
    settings.setValue(QStringLiteral("darkPdfPaper/preset"), paper.presetId);
    settings.setValue(QStringLiteral("darkPdfPaper/lightness"), paper.lightness);
    settings.setValue(QStringLiteral("darkPdfPaper/saturation"), paper.saturation);
}

QColor pdfBackgroundColor(const PdfBackgroundSettings &settings)
{
    const auto normalized = normalizePdfBackgroundSettings(settings);
    const QColor preset = QColor::fromRgb(presets[presetIndex(normalized.presetId)].color);
    if (normalized.lightness < 0 && normalized.saturation < 0)
        return preset;
    const qreal hue = preset.hslHueF();
    const qreal saturation = normalized.saturation < 0 ? preset.hslSaturationF() : normalized.saturation / 100.0;
    const qreal lightness = normalized.lightness < 0 ? preset.lightnessF() : normalized.lightness / 100.0;
    return QColor::fromHslF(hue < 0 ? neutralPresetHue : hue, saturation, lightness).toRgb();
}

class PdfPaperSettingsDialog::PaperPreview final : public QWidget
{
public:
    explicit PaperPreview(QWidget *parent) : QWidget(parent)
    {
        setMinimumSize(174, 182);
    }

    void setPaperColor(const QColor &color)
    {
        paper_ = color;
        update();
    }

    void setPanelColors(const QColor &surface, const QColor &border)
    {
        surface_ = surface;
        border_ = border;
        update();
    }

protected:
    void paintEvent(QPaintEvent *) override
    {
        QPainter painter(this);
        painter.setRenderHint(QPainter::Antialiasing);
        painter.setPen(border_);
        painter.setBrush(surface_);
        painter.drawRoundedRect(QRectF(rect()).adjusted(0.5, 0.5, -0.5, -0.5), 8, 8);

        const QRectF page((width() - 128) / 2.0, (height() - 154) / 2.0, 128, 154);
        painter.setPen(Qt::NoPen);
        painter.setBrush(QColor(0, 0, 0, 35));
        painter.drawRoundedRect(page.translated(0, 2), 4, 4);
        painter.setPen(QColor(255, 255, 255, 35));
        painter.setBrush(paper_);
        painter.drawRoundedRect(page, 4, 4);
        painter.translate(page.topLeft());

        QFont textFont(QStringLiteral("Georgia"));
        textFont.setPixelSize(13);
        textFont.setWeight(QFont::DemiBold);
        painter.setFont(textFont);
        painter.setPen(QColor(241, 243, 246));
        painter.drawText(QRectF(12, 16, 104, 22), Qt::AlignLeft | Qt::AlignVCenter,
                         qt_("Sample text"));

        painter.setPen(Qt::NoPen);
        painter.setBrush(QColor(241, 243, 246, 182));
        painter.drawRoundedRect(QRectF(12, 47, 100, 2), 1, 1);
        painter.drawRoundedRect(QRectF(12, 54, 93, 2), 1, 1);
        painter.drawRoundedRect(QRectF(12, 61, 69, 2), 1, 1);

        painter.setPen(QPen(QColor(241, 243, 246, 100), 1));
        painter.drawLine(QPointF(16, 128), QPointF(112, 128));
        painter.drawLine(QPointF(16, 89), QPointF(16, 128));
        painter.setPen(QPen(QColor(135, 189, 243), 1.6, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
        painter.drawPolyline(QPolygonF{{20, 120}, {39, 110}, {56, 114}, {72, 98}, {88, 102}, {108, 91}});
        painter.setPen(QPen(QColor(234, 168, 123), 1.6, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
        painter.drawPolyline(QPolygonF{{20, 113}, {39, 118}, {56, 107}, {72, 110}, {88, 112}, {108, 101}});
    }

private:
    QColor paper_;
    QColor surface_;
    QColor border_;
};

PdfPaperSettingsDialog::PdfPaperSettingsDialog(const PdfBackgroundSettings &settings, QWidget *parent)
    : QDialog(parent), presets_(new QButtonGroup(this)), lightness_(new QSlider(Qt::Horizontal, this)),
      saturation_(new QSlider(Qt::Horizontal, this)), lightnessValue_(new QLabel(this)),
      saturationValue_(new QLabel(this)), hexValue_(new QLabel(this)), preview_(new PaperPreview(this))
{
    setWindowTitle(qt_("Dark PDF paper"));
    previewTimer_.setSingleShot(true);
    previewTimer_.setInterval(120);
    connect(&previewTimer_, &QTimer::timeout, this, [this] {
        if (previewHandler_)
            previewHandler_(previewColor_);
    });
    if (parent)
        parent->installEventFilter(this);

    auto *container = new QVBoxLayout(this);
    container->setContentsMargins(24, 22, 24, 18);
    container->setSpacing(0);
    container->addWidget(heading(qt_("Dark PDF paper"), this, true));
    container->addSpacing(5);
    container->addWidget(new QLabel(qt_("Applies when the PDF preview is dark."), this));
    container->addSpacing(20);

    auto *content = new QHBoxLayout;
    content->setSpacing(24);
    container->addLayout(content);
    auto *controls = new QVBoxLayout;
    controls->setSpacing(10);
    content->addLayout(controls, 2);
    controls->addWidget(heading(qt_("Paper presets"), this));

    auto *swatches = new QGridLayout;
    swatches->setSpacing(8);
    controls->addLayout(swatches);
    QToolButton *previous = nullptr;
    for (int index = 0; index < int(presets.size()); ++index) {
        const PaperPreset &preset = presets[index];
        auto *button = new QToolButton(this);
        button->setObjectName(QStringLiteral("paperPreset-%1").arg(QLatin1StringView(preset.id)));
        button->setText(qt_(preset.name));
        button->setIcon(swatchIcon(QColor::fromRgb(preset.color)));
        button->setIconSize(swatchSize);
        button->setToolButtonStyle(Qt::ToolButtonTextUnderIcon);
        button->setCheckable(true);
        button->setProperty("paperSwatch", true);
        button->setFocusPolicy(Qt::StrongFocus);
        button->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Fixed);
        button->setMinimumSize(77, 61);
        presets_->addButton(button, index);
        swatches->addWidget(button, index / 4, index % 4);
        if (previous)
            setTabOrder(previous, button);
        previous = button;
    }
    controls->addSpacing(6);

    auto *sliders = new QGridLayout;
    sliders->setHorizontalSpacing(10);
    sliders->setVerticalSpacing(8);
    sliders->setColumnStretch(1, 1);
    controls->addLayout(sliders);
    auto *lightnessTitle = new QLabel(qt_("&Lightness"), this);
    auto *saturationTitle = new QLabel(qt_("&Saturation"), this);
    lightnessTitle->setBuddy(lightness_);
    saturationTitle->setBuddy(saturation_);
    lightness_->setObjectName(QStringLiteral("paperLightness"));
    saturation_->setObjectName(QStringLiteral("paperSaturation"));
    lightness_->setRange(minimumLightness, maximumLightness);
    lightness_->setPageStep(4);
    saturation_->setRange(0, 100);
    saturation_->setPageStep(10);
    for (QLabel *value : {lightnessValue_, saturationValue_}) {
        value->setAlignment(Qt::AlignRight | Qt::AlignVCenter);
        value->setMinimumWidth(value->fontMetrics().horizontalAdvance(QStringLiteral("100%")) + 4);
    }
    sliders->addWidget(lightnessTitle, 0, 0);
    sliders->addWidget(lightness_, 0, 1);
    sliders->addWidget(lightnessValue_, 0, 2);
    sliders->addWidget(saturationTitle, 1, 0);
    sliders->addWidget(saturation_, 1, 1);
    sliders->addWidget(saturationValue_, 1, 2);
    setTabOrder(previous, lightness_);
    setTabOrder(lightness_, saturation_);
    controls->addStretch();

    auto *previewPanel = new QVBoxLayout;
    previewPanel->setSpacing(10);
    content->addLayout(previewPanel, 1);
    previewPanel->addWidget(heading(qt_("Preview"), this));
    previewPanel->addWidget(preview_, 1);
    hexValue_->setObjectName(QStringLiteral("paperHexValue"));
    hexValue_->setFont(QFontDatabase::systemFont(QFontDatabase::FixedFont));
    hexValue_->setAlignment(Qt::AlignCenter);
    previewPanel->addWidget(hexValue_);

    container->addSpacing(20);
    auto *buttons = new QDialogButtonBox(QDialogButtonBox::RestoreDefaults | QDialogButtonBox::Ok | QDialogButtonBox::Cancel, this);
    container->addWidget(buttons);
    connect(buttons, &QDialogButtonBox::accepted, this, &QDialog::accept);
    connect(buttons, &QDialogButtonBox::rejected, this, &QDialog::reject);
    connect(buttons->button(QDialogButtonBox::RestoreDefaults), &QPushButton::clicked, this,
            [this] { setBackgroundSettings({}); });

    connect(presets_, &QButtonGroup::idClicked, this, [this](int index) {
        setBackgroundSettings({QString::fromLatin1(presets[index].id)});
    });
    connect(lightness_, &QSlider::valueChanged, this, [this](int value) {
        const QColor preset = QColor::fromRgb(presets[presets_->checkedId()].color);
        settings_.lightness = value == qRound(preset.lightnessF() * 100) ? -1 : value;
        updatePreview();
    });
    connect(saturation_, &QSlider::valueChanged, this, [this](int value) {
        const QColor preset = QColor::fromRgb(presets[presets_->checkedId()].color);
        settings_.saturation = value == qRound(preset.hslSaturationF() * 100) ? -1 : value;
        updatePreview();
    });
    applyTheme(parent ? parent->palette() : palette());
    setBackgroundSettings(settings);
    presets_->checkedButton()->setFocus();
}

bool PdfPaperSettingsDialog::eventFilter(QObject *watched, QEvent *event)
{
    if (watched == parentWidget() && event->type() == QEvent::PaletteChange)
        applyTheme(parentWidget()->palette());
    return QDialog::eventFilter(watched, event);
}

void PdfPaperSettingsDialog::applyTheme(const QPalette &colors)
{
    const QColor window = colors.color(QPalette::Window);
    const bool dark = window.lightness() < 128;
    const QColor surface = colors.color(QPalette::Base);
    const QColor border(dark ? QStringLiteral("#555860") : QStringLiteral("#cdd3db"));
    preview_->setPanelColors(surface, border);
    setStyleSheet(QStringLiteral(R"(
        QDialog { background: @window; }
        QLabel, QPushButton, QToolButton[paperSwatch="true"] { color: @ink; }
        QPushButton, QToolButton[paperSwatch="true"] { border: 1px solid @border; border-radius: 6px; }
        QPushButton { background: @button; padding: 4px 10px; min-height: 18px; }
        QPushButton:hover, QToolButton[paperSwatch="true"]:hover { background: @hover; }
        QPushButton:default, QPushButton:focus, QToolButton[paperSwatch="true"]:focus { border-color: @accent; }
        QToolButton[paperSwatch="true"] { background: @surface; padding: 5px 4px; min-width: 67px; min-height: 50px; }
        QToolButton[paperSwatch="true"]:checked { border: 2px solid @accent; padding: 4px 3px; }
        QSlider::groove:horizontal { height: 4px; border-radius: 2px; background: @border; }
        QSlider::sub-page:horizontal { border-radius: 2px; background: @accent; }
        QSlider::handle:horizontal {
            background: @surface; border: 1px solid @accent; border-radius: 6px;
            width: 12px; margin: -5px 0;
        }
        QSlider::handle:horizontal:hover, QSlider::handle:horizontal:focus { background: @hover; }
    )").replace(QStringLiteral("@window"), window.name())
        .replace(QStringLiteral("@ink"), colors.color(QPalette::WindowText).name())
        .replace(QStringLiteral("@border"), border.name())
        .replace(QStringLiteral("@button"), colors.color(QPalette::Button).name())
        .replace(QStringLiteral("@surface"), surface.name())
        .replace(QStringLiteral("@hover"), dark ? QStringLiteral("#414650") : QStringLiteral("#e8edf4"))
        .replace(QStringLiteral("@accent"), dark ? QStringLiteral("#648bc3") : QStringLiteral("#2868c9")));
    setPalette(colors);
}

void PdfPaperSettingsDialog::setBackgroundSettings(const PdfBackgroundSettings &settings)
{
    settings_ = normalizePdfBackgroundSettings(settings);
    const int index = presetIndex(settings_.presetId);
    presets_->button(index)->setChecked(true);
    const QColor preset = QColor::fromRgb(presets[index].color);
    const QSignalBlocker blockLightness(lightness_);
    const QSignalBlocker blockSaturation(saturation_);
    lightness_->setValue(settings_.lightness < 0 ? qRound(preset.lightnessF() * 100) : settings_.lightness);
    saturation_->setValue(settings_.saturation < 0 ? qRound(preset.hslSaturationF() * 100) : settings_.saturation);
    updatePreview();
}

void PdfPaperSettingsDialog::updatePreview()
{
    lightnessValue_->setText(qt_("%1%").arg(lightness_->value()));
    saturationValue_->setText(qt_("%1%").arg(saturation_->value()));
    const QColor color = pdfBackgroundColor(settings_);
    if (color == previewColor_)
        return;
    previewColor_ = color;
    preview_->setPaperColor(color);
    hexValue_->setText(color.name().toUpper());
    if (previewHandler_)
        previewTimer_.start();
}

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

/**
 * \file GuiFigureSettings.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#include <config.h>

#include "GuiFigureSettings.h"
#include "PdfRenderLimits.h"
#include "GuiView.h"
#include "qt_helpers.h"

#include "support/gettext.h"

#include <QAbstractButton>
#include <QAbstractItemView>
#include <QApplication>
#include <QButtonGroup>
#include <QCheckBox>
#include <QClipboard>
#include <QComboBox>
#include <QDialog>
#include <QDoubleSpinBox>
#include <QDragEnterEvent>
#include <QDropEvent>
#include <QEvent>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QFontDatabase>
#include <QFormLayout>
#include <QFrame>
#include <QHBoxLayout>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QMessageBox>
#include <QMimeData>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPainter>
#include <QPdfDocument>
#include <QPdfSelection>
#include <QPlainTextEdit>
#include <QPointer>
#include <QPushButton>
#include <QRegularExpression>
#include <QScreen>
#include <QScrollBar>
#include <QScrollArea>
#include <QSignalBlocker>
#include <QSizeGrip>
#include <QSizePolicy>
#include <QSpinBox>
#include <QSplitter>
#include <QSplitterHandle>
#include <QStandardItemModel>
#include <QSyntaxHighlighter>
#include <QTextCharFormat>
#include <QTimer>
#include <QToolButton>
#include <QUrl>
#include <QVBoxLayout>
#include <QWheelEvent>

#include <cmath>
#include <memory>
#include <limits>
#include <utility>

namespace lyx {
namespace frontend {

namespace {

QString escapeLatexText(QString text)
{
	QString const slashToken = QStringLiteral("@@LYX_BACKSLASH@@");
	text.replace(QStringLiteral("\\"), slashToken);
	text.replace(QStringLiteral("{"), QStringLiteral("\\{"));
	text.replace(QStringLiteral("}"), QStringLiteral("\\}"));
	text.replace(QStringLiteral("%"), QStringLiteral("\\%"));
	text.replace(QStringLiteral("&"), QStringLiteral("\\&"));
	text.replace(QStringLiteral("#"), QStringLiteral("\\#"));
	text.replace(QStringLiteral("_"), QStringLiteral("\\_"));
	text.replace(QStringLiteral("$"), QStringLiteral("\\$"));
	text.replace(slashToken, QStringLiteral("\\textbackslash{}"));
	return text;
}


QString safeLabel(QString label)
{
	label.remove(QRegularExpression(QStringLiteral("[\\r\\n{}]")));
	return label.trimmed();
}


QString widthFactor(int percent)
{
	QString factor = QString::number(percent / 100.0, 'f', 2);
	while (factor.endsWith(QLatin1Char('0')))
		factor.chop(1);
	if (factor.endsWith(QLatin1Char('.')))
		factor.chop(1);
	return factor;
}


QString graphicsPath(QString const & environment, QString const & fallback)
{
	QRegularExpression const graphics(
		QStringLiteral(R"(\\includegraphics(?:\[[^\]]*\])?\{([^}]*)\})"));
	QRegularExpressionMatch const match = graphics.match(environment);
	if (match.hasMatch() && !match.captured(1).isEmpty())
		return match.captured(1);
	return fallback.contains(QLatin1Char('/'))
		? fallback : QStringLiteral("figures/") + fallback;
}


QStringList preservedGraphicsOptions(QString const & environment)
{
	QRegularExpression const graphics(
		QStringLiteral(R"(\\includegraphics(?:\[([^\]]*)\])?\{[^}]*\})"));
	QRegularExpressionMatch const match = graphics.match(environment);
	QStringList kept;
	if (!match.hasMatch())
		return kept;
	for (QString option : match.captured(1).split(QLatin1Char(','), Qt::SkipEmptyParts)) {
		QString const key = option.section(QLatin1Char('='), 0, 0).trimmed().toLower();
		if (key == QStringLiteral("width") || key == QStringLiteral("height")
		    || key == QStringLiteral("scale") || key == QStringLiteral("keepaspectratio"))
			continue;
		kept << option.trimmed();
	}
	return kept;
}


class LatexHighlighter : public QSyntaxHighlighter
{
public:
	explicit LatexHighlighter(QTextDocument * document)
		: QSyntaxHighlighter(document)
	{}

protected:
	void highlightBlock(QString const & text) override
	{
		QTextCharFormat command;
		command.setForeground(QColor(QStringLiteral("#65c7e8")));
		command.setFontWeight(QFont::DemiBold);
		apply(text, QRegularExpression(QStringLiteral(R"(\\[A-Za-z@]+|\\.)")), command);

		QTextCharFormat option;
		option.setForeground(QColor(QStringLiteral("#d6b46d")));
		apply(text, QRegularExpression(QStringLiteral(R"([\[\]{}])")), option);

		QTextCharFormat number;
		number.setForeground(QColor(QStringLiteral("#8fcf9a")));
		apply(text, QRegularExpression(QStringLiteral(R"(\b\d+(?:\.\d+)?\b)")), number);

		QTextCharFormat comment;
		comment.setForeground(QColor(QStringLiteral("#78818d")));
		comment.setFontItalic(true);
		apply(text, QRegularExpression(QStringLiteral(R"(%.*$)")), comment);
	}

private:
	void apply(QString const & text, QRegularExpression const & expression,
		QTextCharFormat const & format)
	{
		QRegularExpressionMatchIterator matches = expression.globalMatch(text);
		while (matches.hasNext()) {
			QRegularExpressionMatch const match = matches.next();
			setFormat(match.capturedStart(), match.capturedLength(), format);
		}
	}
};


class WheelSafeComboBox : public QComboBox
{
public:
	using QComboBox::QComboBox;

protected:
	void wheelEvent(QWheelEvent * event) override
	{
		event->ignore();
	}
};


class WheelSafeSpinBox : public QSpinBox
{
public:
	using QSpinBox::QSpinBox;

protected:
	void wheelEvent(QWheelEvent * event) override
	{
		event->ignore();
	}
};


class WheelSafeDoubleSpinBox : public QDoubleSpinBox
{
public:
	using QDoubleSpinBox::QDoubleSpinBox;

protected:
	void wheelEvent(QWheelEvent * event) override
	{
		event->ignore();
	}
};


class FigureLoadingSpinner : public QWidget
{
public:
	explicit FigureLoadingSpinner(QWidget * parent = nullptr)
		: QWidget(parent), timer_(new QTimer(this))
	{
		setFixedSize(42, 42);
		connect(timer_, &QTimer::timeout, this, [this]() {
			rotation_ = (rotation_ + 8) % 360;
			update();
		});
		timer_->start(16);
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.setRenderHint(QPainter::Antialiasing);
		QRectF const ring = QRectF(rect()).adjusted(5.0, 5.0, -5.0, -5.0);
		QPen track(palette().color(QPalette::Mid));
		track.setWidthF(3.0);
		painter.setPen(track);
		painter.drawEllipse(ring);
		QPen accent(palette().color(QPalette::Highlight));
		accent.setWidthF(3.2);
		accent.setCapStyle(Qt::RoundCap);
		painter.setPen(accent);
		painter.drawArc(ring, (90 - rotation_) * 16, -105 * 16);
	}

private:
	QTimer * timer_ = nullptr;
	int rotation_ = 0;
};


class FigurePdfPage : public QWidget
{
public:
	explicit FigurePdfPage(QWidget * parent) : QWidget(parent)
	{
		setAttribute(Qt::WA_OpaquePaintEvent);
	}

	QSize rasterSize() const { return raster_.size(); }

	void setRaster(QImage raster)
	{
		raster_ = std::move(raster);
		update();
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.fillRect(rect(), Qt::white);
		if (!raster_.isNull()) {
			painter.setRenderHint(QPainter::SmoothPixmapTransform);
			// Draw into the backing store without allocating a full-size
			// pixmap when the page raster has reached its pixel budget.
			painter.drawImage(rect(), raster_);
		}
	}

private:
	QImage raster_;
};


class FigurePdfView : public QWidget
{
public:
	explicit FigurePdfView(QWidget * parent = nullptr)
		: QWidget(parent), document_(new QPdfDocument)
	{
		auto * layout = new QVBoxLayout(this);
		layout->setContentsMargins(0, 0, 0, 0);
		layout->setSpacing(0);
		auto * toolbar = new QFrame(this);
		toolbar->setObjectName(QStringLiteral("figurePreviewToolbar"));
		auto * tools = new QHBoxLayout(toolbar);
		tools->setContentsMargins(10, 8, 10, 8);
		tools->setSpacing(6);
		previous_ = new QToolButton(toolbar);
		previous_->setText(QStringLiteral("<"));
		previous_->setToolTip(qt_("Previous page"));
		next_ = new QToolButton(toolbar);
		next_->setText(QStringLiteral(">"));
		next_->setToolTip(qt_("Next page"));
		page_ = new WheelSafeSpinBox(toolbar);
		page_->setRange(1, 1);
		page_->setPrefix(qt_("Page "));
		page_->setSuffix(QStringLiteral(" / 0"));
		page_->setKeyboardTracking(false);
		page_->setButtonSymbols(QAbstractSpinBox::NoButtons);
		page_->setToolTip(qt_("Current page"));
		zoomOut_ = new QToolButton(toolbar);
		zoomOut_->setText(QStringLiteral("-"));
		zoomOut_->setToolTip(qt_("Zoom out"));
		zoom_ = new WheelSafeDoubleSpinBox(toolbar);
		zoom_->setRange(25.0, 400.0);
		zoom_->setSingleStep(10.0);
		zoom_->setValue(100.0);
		zoom_->setDecimals(0);
		zoom_->setSuffix(QStringLiteral("%"));
		zoom_->setKeyboardTracking(false);
		zoom_->setButtonSymbols(QAbstractSpinBox::NoButtons);
		zoom_->setToolTip(qt_("PDF zoom; hold Ctrl while scrolling to zoom around the pointer"));
		zoomIn_ = new QToolButton(toolbar);
		zoomIn_->setText(QStringLiteral("+"));
		zoomIn_->setToolTip(qt_("Zoom in"));
		fit_ = new QPushButton(qt_("Fit width"), toolbar);
		fit_->setToolTip(qt_("Fit pages to the preview width"));
		tools->addWidget(previous_);
		tools->addWidget(next_);
		tools->addWidget(page_);
		tools->addStretch(1);
		tools->addWidget(zoomOut_);
		tools->addWidget(zoom_);
		tools->addWidget(zoomIn_);
		tools->addWidget(fit_);
		layout->addWidget(toolbar);

		scroll_ = new QScrollArea(this);
		scroll_->setObjectName(QStringLiteral("figurePdfScroll"));
		scroll_->setAlignment(Qt::AlignHCenter | Qt::AlignTop);
		scroll_->setWidgetResizable(false);
		pageStrip_ = new QWidget(scroll_);
		pageLayout_ = new QVBoxLayout(pageStrip_);
		pageLayout_->setContentsMargins(14, 14, 14, 14);
		pageLayout_->setSpacing(14);
		scroll_->setWidget(pageStrip_);
		scroll_->viewport()->installEventFilter(this);
		layout->addWidget(scroll_, 1);

		info_ = new QLabel(qt_("Temporary preview | Article changes are applied only when you confirm."), this);
		info_->setObjectName(QStringLiteral("figurePreviewInfo"));
		info_->setContentsMargins(12, 8, 12, 8);
		layout->addWidget(info_);

		connect(previous_, &QToolButton::clicked, this, [this]() { setPage(currentPage_ - 1); });
		connect(next_, &QToolButton::clicked, this, [this]() { setPage(currentPage_ + 1); });
		connect(page_, qOverload<int>(&QSpinBox::valueChanged), this,
			[this](int value) { setPage(value - 1); });
		connect(zoomOut_, &QToolButton::clicked, this, [this]() { setZoom(zoom_->value() - 10.0); });
		connect(zoomIn_, &QToolButton::clicked, this, [this]() { setZoom(zoom_->value() + 10.0); });
		connect(zoom_, qOverload<double>(&QDoubleSpinBox::valueChanged), this,
			[this](double value) {
				fitWidth_ = false;
				renderPages(value / 100.0, true);
			});
		connect(fit_, &QPushButton::clicked, this, [this]() {
			fitWidth_ = true;
			int const page = currentPage_;
			renderPages(-1.0, false);
			QTimer::singleShot(0, this, [this, page]() { scrollToPage(page); });
		});
		connect(scroll_->verticalScrollBar(), &QScrollBar::valueChanged,
			this, [this](int) {
				updateCurrentPageFromScroll();
				visibleRenderTimer_->start();
			});
		visibleRenderTimer_ = new QTimer(this);
		visibleRenderTimer_->setSingleShot(true);
		visibleRenderTimer_->setInterval(35);
		connect(visibleRenderTimer_, &QTimer::timeout, this, [this]() {
			renderVisiblePages(renderGeneration_);
		});
		resizeRenderTimer_ = new QTimer(this);
		resizeRenderTimer_->setSingleShot(true);
		resizeRenderTimer_->setInterval(90);
		connect(resizeRenderTimer_, &QTimer::timeout, this, [this]() {
			if (!fitWidth_ || !document_ || document_->pageCount() == 0)
				return;
			int const page = currentPage_;
			renderPages(-1.0, false);
			QTimer::singleShot(0, this, [this, page]() { scrollToPage(page); });
		});
		showLoading();
	}

	~FigurePdfView() override
	{
		QObject::disconnect(scroll_->verticalScrollBar(), nullptr, this, nullptr);
		clearPages();
	}

	bool loadPdf(QString const & path, QString const & caption)
	{
		std::unique_ptr<QPdfDocument> candidate(new QPdfDocument);
		if (candidate->load(path) != QPdfDocument::Error::None)
			return false;
		document_.swap(candidate);
		currentPage_ = locateCaption(caption);
		int const pages = qMax(1, document_->pageCount());
		{
			QSignalBlocker blocker(page_);
			page_->setRange(1, pages);
			page_->setSuffix(QStringLiteral(" / %1").arg(document_->pageCount()));
			page_->setValue(currentPage_ + 1);
		}
		renderPages(-1.0, false);
		QTimer::singleShot(0, this, [this]() { scrollToPage(currentPage_); });
		return true;
	}

	void enablePdfReplacement(std::function<bool(QString const &)> replace)
	{
		replace_ = std::move(replace);
		setAcceptDrops(true);
		info_->setText(qt_("Drop a PDF here to replace the figure source immediately."));
	}

	void showError(QString const & message)
	{
		showMessage(message);
	}

	void showLoading()
	{
		clearPages();
		auto * holder = new QWidget(pageStrip_);
		auto * layout = new QVBoxLayout(holder);
		layout->setContentsMargins(24, 24, 24, 24);
		layout->addStretch(1);
		layout->addWidget(new FigureLoadingSpinner(holder), 0, Qt::AlignHCenter);
		auto * label = new QLabel(qt_("Generating temporary PDF preview..."), holder);
		label->setObjectName(QStringLiteral("figurePreviewLoadingText"));
		label->setAlignment(Qt::AlignCenter);
		layout->addSpacing(10);
		layout->addWidget(label, 0, Qt::AlignHCenter);
		layout->addStretch(1);
		QSize const size(qMax(320, scroll_->viewport()->width()),
			qMax(420, scroll_->viewport()->height()));
		holder->setFixedSize(size);
		pageLayout_->addWidget(holder);
		pageStrip_->setFixedSize(size.width() + 28, size.height() + 28);
		updatePageControls();
	}

protected:
	void dragEnterEvent(QDragEnterEvent * event) override
	{
		if (event->possibleActions().testFlag(Qt::CopyAction)
		    && !droppedPdf(event->mimeData()).isEmpty()) {
			event->setDropAction(Qt::CopyAction);
			event->accept();
		}
	}

	void dropEvent(QDropEvent * event) override
	{
		QString const path = droppedPdf(event->mimeData());
		if (!event->possibleActions().testFlag(Qt::CopyAction)
		    || path.isEmpty() || !replace_(path))
			return;
		event->setDropAction(Qt::CopyAction);
		event->accept();
	}

	bool eventFilter(QObject * watched, QEvent * event) override
	{
		if (watched == scroll_->viewport() && event->type() == QEvent::Resize)
			resizeRenderTimer_->start();
#if QT_VERSION >= QT_VERSION_CHECK(6, 6, 0)
		if (watched == scroll_->viewport() && event->type() == QEvent::DevicePixelRatioChange
		    && visibleRenderTimer_)
			visibleRenderTimer_->start();
#endif
		if (watched == scroll_->viewport() && event->type() == QEvent::Wheel) {
			auto * wheel = static_cast<QWheelEvent *>(event);
			if (wheel->modifiers().testFlag(Qt::ControlModifier)
			    && document_ && document_->pageCount() > 0) {
				int const delta = !wheel->pixelDelta().isNull()
					? wheel->pixelDelta().y() : wheel->angleDelta().y();
				if (delta != 0) {
					double const factor = !wheel->pixelDelta().isNull()
						? std::pow(1.0025, delta)
						: std::pow(1.1, delta / 120.0);
					setZoomAround(zoom_->value() * factor, wheel->position());
				}
				wheel->accept();
				return true;
			}
		}
		return QWidget::eventFilter(watched, event);
	}

private:
	QString droppedPdf(QMimeData const * mime) const
	{
		if (!replace_ || !mime->hasUrls())
			return {};
		QList<QUrl> const urls = mime->urls();
		if (urls.size() != 1 || !urls.front().isLocalFile())
			return {};
		QFileInfo const file(urls.front().toLocalFile());
		return file.isFile() && file.suffix().compare(QLatin1String("pdf"),
			Qt::CaseInsensitive) == 0 ? file.absoluteFilePath() : QString();
	}

	int locateCaption(QString const & caption) const
	{
		if (caption.trimmed().size() < 2)
			return qBound(0, currentPage_, qMax(0, document_->pageCount() - 1));
		for (int page = 0; page < document_->pageCount(); ++page) {
			if (document_->getAllText(page).text().contains(caption.trimmed(), Qt::CaseInsensitive))
				return page;
		}
		return qBound(0, currentPage_, qMax(0, document_->pageCount() - 1));
	}

	void setPage(int page)
	{
		if (!document_ || document_->pageCount() == 0)
			return;
		currentPage_ = qBound(0, page, document_->pageCount() - 1);
		{
			QSignalBlocker blocker(page_);
			page_->setValue(currentPage_ + 1);
		}
		scrollToPage(currentPage_);
		updatePageControls();
	}

	void setZoom(double value)
	{
		fitWidth_ = false;
		zoom_->setValue(qBound(25.0, value, 400.0));
	}

	void setZoomAround(double value, QPointF const & viewportPoint)
	{
		double const bounded = qBound(25.0, value, 400.0);
		if (qAbs(bounded - zoom_->value()) < 0.01)
			return;
		double const oldWidth = qMax(1, pageStrip_->width());
		double const oldHeight = qMax(1, pageStrip_->height());
		double const xRatio = (scroll_->horizontalScrollBar()->value()
			+ viewportPoint.x()) / oldWidth;
		double const yRatio = (scroll_->verticalScrollBar()->value()
			+ viewportPoint.y()) / oldHeight;
		fitWidth_ = false;
		{
			QSignalBlocker blocker(zoom_);
			zoom_->setValue(bounded);
		}
		renderPages(bounded / 100.0, false);
		QTimer::singleShot(0, this, [this, xRatio, yRatio, viewportPoint]() {
			scroll_->horizontalScrollBar()->setValue(qRound(
				xRatio * pageStrip_->width() - viewportPoint.x()));
			scroll_->verticalScrollBar()->setValue(qRound(
				yRatio * pageStrip_->height() - viewportPoint.y()));
			updateCurrentPageFromScroll();
		});
	}

	void clearPages()
	{
		++renderGeneration_;
		if (visibleRenderTimer_)
			visibleRenderTimer_->stop();
		// Removing widgets can synchronously change scrollbar/layout state.
		// Forget their addresses before any deletion can trigger a callback.
		QSignalBlocker blockVertical(scroll_->verticalScrollBar());
		QSignalBlocker blockHorizontal(scroll_->horizontalScrollBar());
		pageImages_.clear();
		while (QLayoutItem * item = pageLayout_->takeAt(0)) {
			delete item->widget();
			delete item;
		}
	}

	void showMessage(QString const & message)
	{
		clearPages();
		auto * label = new QLabel(message, pageStrip_);
		label->setAlignment(Qt::AlignCenter);
		label->setMinimumSize(320, 420);
		label->setWordWrap(true);
		pageLayout_->addWidget(label);
		pageStrip_->setFixedSize(qMax(348, scroll_->viewport()->width()),
			qMax(448, scroll_->viewport()->height()));
		updatePageControls();
	}

	void renderPages(double requestedZoom = -1.0, bool preserveCenter = true)
	{
		if (!document_ || document_->pageCount() == 0)
			return;
		double const oldWidth = qMax(1, pageStrip_->width());
		double const oldHeight = qMax(1, pageStrip_->height());
		double const centerXRatio = (scroll_->horizontalScrollBar()->value()
			+ scroll_->viewport()->width() / 2.0) / oldWidth;
		double const centerYRatio = (scroll_->verticalScrollBar()->value()
			+ scroll_->viewport()->height() / 2.0) / oldHeight;
		double widestPage = 0.0;
		for (int page = 0; page < document_->pageCount(); ++page)
			widestPage = qMax(widestPage, document_->pagePointSize(page).width());
		if (widestPage <= 0.0)
			return;
		double scale = requestedZoom > 0.0 ? requestedZoom : zoom_->value() / 100.0;
		if (fitWidth_) {
			scale = qMax(0.25, (scroll_->viewport()->width() - 42.0) / widestPage);
			QSignalBlocker blocker(zoom_);
			zoom_->setValue(qBound(25.0, scale * 100.0, 400.0));
		}
		int const preservedPage = currentPage_;
		clearPages();
		quint64 const generation = renderGeneration_;
		int contentWidth = 0;
		int contentHeight = 28 + qMax(0, document_->pageCount() - 1) * pageLayout_->spacing();
		for (int page = 0; page < document_->pageCount(); ++page) {
			QSizeF const points = document_->pagePointSize(page);
			QSize const logical(qMax(1, qRound(points.width() * scale)),
				qMax(1, qRound(points.height() * scale)));
			auto * image = new FigurePdfPage(pageStrip_);
			image->setFixedSize(logical);
			pageLayout_->addWidget(image, 0, Qt::AlignHCenter);
			pageImages_.append(image);
			contentWidth = qMax(contentWidth, logical.width());
			contentHeight += logical.height();
		}
		pageStrip_->setFixedSize(contentWidth + 28, contentHeight);
		currentPage_ = qBound(0, preservedPage, document_->pageCount() - 1);
		if (preserveCenter) {
			QTimer::singleShot(0, this, [this, generation, centerXRatio, centerYRatio]() {
				if (generation != renderGeneration_)
					return;
				scroll_->horizontalScrollBar()->setValue(qRound(
					centerXRatio * pageStrip_->width() - scroll_->viewport()->width() / 2.0));
				scroll_->verticalScrollBar()->setValue(qRound(
					centerYRatio * pageStrip_->height() - scroll_->viewport()->height() / 2.0));
				updateCurrentPageFromScroll();
				renderVisiblePages(generation);
			});
		} else
			QTimer::singleShot(0, this, [this, generation]() { renderVisiblePages(generation); });
		updatePageControls();
	}

	void renderVisiblePages(quint64 generation)
	{
		if (generation != renderGeneration_ || !document_
		    || pageImages_.size() != document_->pageCount())
			return;
		int const viewportTop = scroll_->verticalScrollBar()->value();
		int const margin = qMax(1, scroll_->viewport()->height());
		int const renderTop = qMax(0, viewportTop - margin);
		int const renderBottom = viewportTop + scroll_->viewport()->height() + margin;
		auto const nearby = [renderTop, renderBottom](QWidget const * image) {
			QRect const geometry = image->geometry();
			return geometry.bottom() >= renderTop && geometry.top() <= renderBottom;
		};
		int nearbyPages = 0;
		for (FigurePdfPage const * image : pageImages_) {
			if (nearby(image))
				++nearbyPages;
		}
		qint64 const perPageBudget = qMin(pdfPagePixelBudget,
			qint64(pdfCacheBudgetKiB) * 1024 / 4 / qMax(1, nearbyPages));
		qreal const dpr = scroll_->viewport()->devicePixelRatioF();
		auto const targetPixels = [&](FigurePdfPage const * image) {
			return nearby(image)
				? boundedPdfRasterSize(QSizeF(image->size()) * dpr, perPageBudget)
				: QSize();
		};
		// Evict offscreen and old-density rasters before allocating replacements.
		for (FigurePdfPage * image : pageImages_) {
			if (!image->rasterSize().isEmpty() && image->rasterSize() != targetPixels(image))
				image->setRaster({});
		}
		for (int page = 0; page < pageImages_.size(); ++page) {
			FigurePdfPage * image = pageImages_.at(page);
			if (!image->rasterSize().isEmpty())
				continue;
			QSize const pixels = targetPixels(image);
			if (pixels.isEmpty())
				continue;
			QImage rendered = document_->render(page, pixels);
			if (generation != renderGeneration_)
				return;
			if (!rendered.isNull())
				image->setRaster(std::move(rendered));
		}
	}

	void scrollToPage(int page)
	{
		if (page < 0 || page >= pageImages_.size())
			return;
		int const target = qMax(0, pageImages_.at(page)->geometry().top()
			- pageLayout_->contentsMargins().top());
		scroll_->verticalScrollBar()->setValue(target);
		scroll_->horizontalScrollBar()->setValue(0);
	}

	void updateCurrentPageFromScroll()
	{
		if (!document_ || pageImages_.isEmpty())
			return;
		int const viewportCenter = scroll_->verticalScrollBar()->value()
			+ scroll_->viewport()->height() / 2;
		int nearest = 0;
		int nearestDistance = std::numeric_limits<int>::max();
		for (int page = 0; page < pageImages_.size(); ++page) {
			int const center = pageImages_.at(page)->geometry().center().y();
			int const distance = qAbs(center - viewportCenter);
			if (distance < nearestDistance) {
				nearestDistance = distance;
				nearest = page;
			}
		}
		if (nearest == currentPage_)
			return;
		currentPage_ = nearest;
		QSignalBlocker blocker(page_);
		page_->setValue(currentPage_ + 1);
		updatePageControls();
	}

	void updatePageControls()
	{
		bool const ready = document_ && document_->pageCount() > 0
			&& pageImages_.size() == document_->pageCount();
		previous_->setEnabled(ready && currentPage_ > 0);
		next_->setEnabled(ready && currentPage_ + 1 < document_->pageCount());
		page_->setEnabled(ready);
		zoom_->setEnabled(ready);
		zoomOut_->setEnabled(ready);
		zoomIn_->setEnabled(ready);
		fit_->setEnabled(ready);
	}

	std::unique_ptr<QPdfDocument> document_;
	std::function<bool(QString const &)> replace_;
	QLabel * info_ = nullptr;
	QScrollArea * scroll_ = nullptr;
	QWidget * pageStrip_ = nullptr;
	QVBoxLayout * pageLayout_ = nullptr;
	QList<FigurePdfPage *> pageImages_;
	QToolButton * previous_ = nullptr;
	QToolButton * next_ = nullptr;
	QSpinBox * page_ = nullptr;
	QToolButton * zoomOut_ = nullptr;
	QDoubleSpinBox * zoom_ = nullptr;
	QToolButton * zoomIn_ = nullptr;
	QPushButton * fit_ = nullptr;
	QTimer * visibleRenderTimer_ = nullptr;
	QTimer * resizeRenderTimer_ = nullptr;
	int currentPage_ = 0;
	bool fitWidth_ = true;
	quint64 renderGeneration_ = 0;
};


struct WorkbenchContext {
	QString baseUrl;
	QString launchId;
	QByteArray capability;
	bool valid = false;
};


struct FigurePreviewRequestState {
	bool closing = false;
	bool requestRunning = false;
	bool requestPending = false;
	quint64 desiredVersion = 0;
	QPointer<QNetworkReply> activeReply;
};


WorkbenchContext readWorkbenchContext()
{
	WorkbenchContext context;
	context.baseUrl = qEnvironmentVariable("LYX_WORKBENCH_BASE_URL");
	context.launchId = qEnvironmentVariable("LYX_WORKBENCH_LAUNCH_ID");
	context.capability = qgetenv("LYX_WORKBENCH_RUNTIME_CAPABILITY");
	context.valid = QUrl(context.baseUrl).isValid()
		&& !context.launchId.isEmpty() && !context.capability.isEmpty();
	if (context.valid)
		return context;

	QString const path = qEnvironmentVariable("LYX_WORKBENCH_CONTEXT_FILE");
	context.capability = qgetenv("LYX_WORKBENCH_CAPABILITY");
	QFile file(path);
	if (path.isEmpty() || context.capability.isEmpty() || !file.open(QIODevice::ReadOnly))
		return context;
	QJsonDocument const document = QJsonDocument::fromJson(file.readAll());
	QJsonObject const root = document.object();
	if (root.value(QStringLiteral("schema")).toString() != QStringLiteral("lyx-workbench/native-launch/v1"))
		return context;
	context.baseUrl = root.value(QStringLiteral("baseUrl")).toString();
	context.launchId = root.value(QStringLiteral("launchId")).toString();
	context.valid = QUrl(context.baseUrl).isValid() && !context.launchId.isEmpty();
	return context;
}


QFrame * card(QString const & title, QWidget * parent, QVBoxLayout *& content)
{
	auto * frame = new QFrame(parent);
	frame->setObjectName(QStringLiteral("figureCard"));
	auto * layout = new QVBoxLayout(frame);
	layout->setContentsMargins(14, 12, 14, 14);
	layout->setSpacing(10);
	auto * heading = new QLabel(title, frame);
	heading->setObjectName(QStringLiteral("figureCardTitle"));
	layout->addWidget(heading);
	content = layout;
	return frame;
}

} // namespace


QString findFigureLatexEnvironment(QString const & document_source,
	QString const & label, QString const & file_name)
{
	QRegularExpression const figures(
		QStringLiteral(R"(\\begin\{figure\*?\}(?:\[[^\]]*\])?.*?\\end\{figure\*?\})"),
		QRegularExpression::DotMatchesEverythingOption);
	QRegularExpressionMatchIterator matches = figures.globalMatch(document_source);
	QString fileMatch;
	while (matches.hasNext()) {
		QString const environment = matches.next().captured(0);
		if (!label.isEmpty() && environment.contains(
			QStringLiteral("\\label{") + label + QLatin1Char('}')))
			return environment;
		if (fileMatch.isEmpty() && !file_name.isEmpty() && environment.contains(file_name))
			fileMatch = environment;
	}
	return fileMatch;
}


QString makeFigureLatex(FigureDialogValues const & values,
	QString const & existing_environment)
{
	bool const wide = values.wide && values.placement != "H";
	QString const environment = wide ? QStringLiteral("figure*") : QStringLiteral("figure");
	QString placement = toqstr(values.placement);
	if (placement.isEmpty() || placement == QStringLiteral("document")
	    || placement == QStringLiteral("class"))
		placement.clear();
	QString alignment;
	if (values.alignment == "left") alignment = QStringLiteral("\\raggedright");
	else if (values.alignment == "center") alignment = QStringLiteral("\\centering");
	else if (values.alignment == "right") alignment = QStringLiteral("\\raggedleft");
	else if (existing_environment.contains(QStringLiteral("\\centering"))) alignment = QStringLiteral("\\centering");

	QStringList options = preservedGraphicsOptions(existing_environment);
	QString const basis = wide ? QStringLiteral("\\textwidth") : QStringLiteral("\\columnwidth");
	options << QStringLiteral("width=%1%2").arg(widthFactor(values.width), basis)
		<< QStringLiteral("keepaspectratio");
	QString const path = graphicsPath(existing_environment, values.file_name);

	QStringList lines;
	lines << QStringLiteral("\\begin{%1}%2").arg(environment,
		placement.isEmpty() ? QString() : QStringLiteral("[%1]").arg(placement));
	if (!alignment.isEmpty())
		lines << QStringLiteral("  %1").arg(alignment);
	lines << QStringLiteral("  \\includegraphics[%1]{%2}").arg(options.join(QLatin1Char(',')), path);
	if (!values.caption.isEmpty())
		lines << QStringLiteral("  \\caption{%1}").arg(escapeLatexText(values.caption));
	if (!values.label.isEmpty())
		lines << QStringLiteral("  \\label{%1}").arg(safeLabel(values.label));
	lines << QStringLiteral("\\end{%1}").arg(environment);
	return lines.join(QLatin1Char('\n'));
}


bool showFigureDialog(GuiView * view, QString const & title,
	QString const & description_text, FigureDialogValues & values,
	FigurePreviewBuilder const & preview_builder,
	FigureEditorScalePreview const & editor_scale_preview,
	FigureSourceReplacement const & source_replacement,
	FigureSourceRollback const & source_rollback)
{
	Q_UNUSED(description_text);
	QDialog dialog(view);
	dialog.setObjectName(QStringLiteral("figureInspector"));
	dialog.setWindowTitle(title);
	dialog.setAttribute(Qt::WA_AlwaysShowToolTips, true);
	// The inspector contains a full PDF preview and must remain usable when
	// the main window is small or the display is scaled.  Keep the normal
	// dialog semantics, but expose the native maximize/minimize controls and
	// resize affordance instead of forcing a fixed-size child dialog.
	dialog.setWindowFlags(dialog.windowFlags() | Qt::WindowSystemMenuHint
		| Qt::WindowMinimizeButtonHint | Qt::WindowMaximizeButtonHint);
	dialog.setMinimumSize(1040, 640);
	QRect const available = view->screen()->availableGeometry();
	dialog.resize(qMin(1480, available.width() - 80), qMin(900, available.height() - 80));
	dialog.setStyleSheet(QStringLiteral(R"CSS(
		QDialog#figureInspector { background: #17191c; color: #edf0f3; }
		QDialog#figureInspector QFrame#figureHeader { background: #1b1e22; border-bottom: 1px solid #34383f; }
		QDialog#figureInspector QLabel#figureTitle { font-size: 18px; font-weight: 650; }
		QDialog#figureInspector QLabel#figureSubtitle { color: #9aa3ad; }
		QDialog#figureInspector QLabel#figureStatus { color: #7fd38b; font-weight: 600; }
		QDialog#figureInspector QFrame#figureCard { background: #202328; border: 1px solid #353a42; border-radius: 10px; }
		QDialog#figureInspector QLabel#figureCardTitle { font-weight: 650; color: #f3f5f7; }
		QDialog#figureInspector QLineEdit, QDialog#figureInspector QComboBox,
		QDialog#figureInspector QSpinBox, QDialog#figureInspector QDoubleSpinBox,
		QDialog#figureInspector QPlainTextEdit { background: #292d32; border: 1px solid #414750; border-radius: 6px; padding: 6px; selection-background-color: #276f98; }
		QDialog#figureInspector QPushButton, QDialog#figureInspector QToolButton { min-height: 28px; background: #2a2e33; border: 1px solid #444a52; border-radius: 6px; padding: 2px 10px; }
		QDialog#figureInspector QPushButton:hover, QDialog#figureInspector QToolButton:hover { background: #343941; }
		QDialog#figureInspector QPushButton:checked { background: #245f82; border-color: #3da6d9; }
		QDialog#figureInspector QPushButton#figureSourceButton { text-align: left; background: #292d32; border-color: #414750; padding: 6px 10px; }
		QDialog#figureInspector QPushButton#figureSourceButton:hover { background: #343941; border-color: #58b8e8; }
		QDialog#figureInspector QPushButton#figureSourceButton:disabled { color: #edf0f3; background: #292d32; border-color: #414750; }
		QDialog#figureInspector QPushButton#figureApply { background: #2796d2; border-color: #2796d2; color: white; font-weight: 650; }
		QDialog#figureInspector QFrame#figurePreviewToolbar { background: #202328; border-bottom: 1px solid #353a42; }
		QDialog#figureInspector QScrollArea#figurePdfScroll { background: #30343a; border: 0; }
		QDialog#figureInspector QLabel#figurePreviewInfo { color: #9aa3ad; background: #202328; border-top: 1px solid #353a42; }
		QDialog#figureInspector QSplitter#figureSplitter::handle:horizontal { background: #4b5563; width: 8px; margin: 0 1px; }
		QDialog#figureInspector QSplitter#figureSplitter::handle:horizontal:hover { background: #3da6d9; }
		QDialog#figureInspector QSplitter#figureSplitter::handle:horizontal:pressed { background: #2796d2; }
	)CSS"));

	auto * outer = new QVBoxLayout(&dialog);
	outer->setContentsMargins(0, 0, 0, 0);
	outer->setSpacing(0);
	auto * header = new QFrame(&dialog);
	header->setObjectName(QStringLiteral("figureHeader"));
	auto * headerLayout = new QHBoxLayout(header);
	headerLayout->setContentsMargins(18, 12, 18, 12);
	auto * titles = new QVBoxLayout;
	titles->setSpacing(1);
	auto * heading = new QLabel(title, header);
	heading->setObjectName(QStringLiteral("figureTitle"));
	auto * subtitle = new QLabel(values.file_name, header);
	subtitle->setObjectName(QStringLiteral("figureSubtitle"));
	subtitle->setTextFormat(Qt::PlainText);
	titles->addWidget(heading);
	titles->addWidget(subtitle);
	headerLayout->addLayout(titles);
	headerLayout->addStretch(1);
	auto * status = new QLabel(preview_builder ? qt_("Preview pending") : qt_("Preview unavailable"), header);
	status->setObjectName(QStringLiteral("figureStatus"));
	auto * autoPreview = new QCheckBox(qt_("Auto preview"), header);
	autoPreview->setChecked(bool(preview_builder));
	autoPreview->setEnabled(bool(preview_builder));
	headerLayout->addWidget(status);
	headerLayout->addSpacing(10);
	headerLayout->addWidget(autoPreview);
	outer->addWidget(header);

	auto * splitter = new QSplitter(Qt::Horizontal, &dialog);
	splitter->setObjectName(QStringLiteral("figureSplitter"));
	splitter->setChildrenCollapsible(false);
	splitter->setHandleWidth(8);
	splitter->setAttribute(Qt::WA_Hover, true);
	auto * leftScroll = new QScrollArea(splitter);
	leftScroll->setFrameShape(QFrame::NoFrame);
	leftScroll->setWidgetResizable(true);
	auto * left = new QWidget(leftScroll);
	auto * leftLayout = new QVBoxLayout(left);
	leftLayout->setContentsMargins(12, 12, 10, 12);
	leftLayout->setSpacing(10);

	QVBoxLayout * contentLayout = nullptr;
	QFrame * contentCard = card(qt_("Content"), left, contentLayout);
	auto * contentForm = new QFormLayout;
	contentForm->setHorizontalSpacing(12);
	auto * file = new QPushButton(values.file_name, contentCard);
	file->setObjectName(QStringLiteral("figureSourceButton"));
	file->setCursor(source_replacement ? Qt::PointingHandCursor : Qt::ArrowCursor);
	file->setEnabled(bool(source_replacement));
	file->setToolTip(source_replacement
		? qt_("Click to replace this project file with another file of the same format. Cancel restores the original source.")
		: qt_("The source file is fixed for this operation."));
	auto * caption = new QLineEdit(values.caption, contentCard);
	caption->setReadOnly(values.caption_has_structure);
	if (values.caption_has_structure)
		caption->setToolTip(qt_("This caption contains native LyX structures such as formulas or references. Edit it in the document; Figure Settings will preserve it unchanged."));
	auto * label = new QLineEdit(values.label, contentCard);
	contentForm->addRow(qt_("File:"), file);
	contentForm->addRow(qt_("Caption:"), caption);
	contentForm->addRow(qt_("Label:"), label);
	contentLayout->addLayout(contentForm);
	leftLayout->addWidget(contentCard);

	QVBoxLayout * sizeLayout = nullptr;
	QFrame * sizeCard = card(qt_("Size & span"), left, sizeLayout);
	auto * modeRow = new QHBoxLayout;
	modeRow->setSpacing(0);
	auto * columnMode = new QPushButton(qt_("Column"), sizeCard);
	auto * fullMode = new QPushButton(qt_("Full width"), sizeCard);
	auto * customMode = new QPushButton(qt_("Custom"), sizeCard);
	for (QPushButton * button : {columnMode, fullMode, customMode}) {
		button->setCheckable(true);
		modeRow->addWidget(button, 1);
	}
	auto * modes = new QButtonGroup(sizeCard);
	modes->setExclusive(true);
	modes->addButton(columnMode, 0);
	modes->addButton(fullMode, 1);
	modes->addButton(customMode, 2);
	sizeLayout->addLayout(modeRow);
	auto * sizeForm = new QFormLayout;
	auto makeSteppedPercent = [sizeCard](WheelSafeSpinBox *& spin, int minimum,
		int maximum, int value, QString const & tooltip) {
		auto * control = new QWidget(sizeCard);
		auto * row = new QHBoxLayout(control);
		row->setContentsMargins(0, 0, 0, 0);
		row->setSpacing(2);
		auto * minus = new QToolButton(control);
		minus->setText(QStringLiteral("−"));
		minus->setAutoRaise(true);
		minus->setFixedWidth(28);
		minus->setAccessibleName(qt_("Decrease percentage"));
		auto * plus = new QToolButton(control);
		plus->setText(QStringLiteral("+"));
		plus->setAutoRaise(true);
		plus->setFixedWidth(28);
		plus->setAccessibleName(qt_("Increase percentage"));
		spin = new WheelSafeSpinBox(control);
		spin->setRange(minimum, maximum);
		spin->setSingleStep(10);
		spin->setValue(qBound(minimum, value, maximum));
		spin->setSuffix(QStringLiteral(" %"));
		spin->setButtonSymbols(QAbstractSpinBox::NoButtons);
		spin->setToolTip(tooltip);
		row->addWidget(minus);
		row->addWidget(spin, 1);
		row->addWidget(plus);
		auto updateButtons = [spin, minus, plus]() {
			minus->setEnabled(spin->value() > spin->minimum());
			plus->setEnabled(spin->value() < spin->maximum());
		};
		QObject::connect(minus, &QToolButton::clicked, spin, [spin]() {
			spin->setValue(spin->value() - spin->singleStep());
		});
		QObject::connect(plus, &QToolButton::clicked, spin, [spin]() {
			spin->setValue(spin->value() + spin->singleStep());
		});
		QObject::connect(spin, qOverload<int>(&QSpinBox::valueChanged), control,
			[updateButtons](int) { updateButtons(); });
		updateButtons();
		return control;
	};
	WheelSafeSpinBox * width = nullptr;
	QWidget * widthControl = makeSteppedPercent(width, 10, 100, values.width,
		qt_("Custom figure width as a percentage of the text width."));
	WheelSafeSpinBox * editorScale = nullptr;
	QWidget * editorScaleControl = makeSteppedPercent(editorScale, 1, 1000,
		values.editor_scale,
		qt_("Scales only the graphic shown in the LyX editor; LaTeX output size is unchanged."));
	auto * wide = new QCheckBox(qt_("Span both columns"), sizeCard);
	wide->setChecked(values.wide);
	sizeForm->addRow(qt_("Custom width:"), widthControl);
	sizeForm->addRow(qt_("Editor preview size:"), editorScaleControl);
	sizeForm->addRow(QString(), wide);
	sizeLayout->addLayout(sizeForm);
	leftLayout->addWidget(sizeCard);

	QVBoxLayout * placementLayout = nullptr;
	QFrame * placementCard = card(qt_("Placement"), left, placementLayout);
	auto * placementForm = new QFormLayout;
	auto * placementMode = new WheelSafeComboBox(placementCard);
	placementMode->addItem(qt_("Use document default"), QStringLiteral("document"));
	placementMode->addItem(qt_("Normal float"), QStringLiteral("float"));
	placementMode->addItem(qt_("Exact here ([H], float package)"), QStringLiteral("exact"));
	placementMode->view()->setMouseTracking(true);
	placementMode->view()->setStyleSheet(QStringLiteral(
		"QAbstractItemView::item:disabled {"
		" color: #69727d;"
		" background-color: #24292f;"
		"}"
		"QAbstractItemView::item:selected:disabled {"
		" color: #69727d;"
		" background-color: #2a3037;"
		"}"));
	placementMode->setToolTip(qt_("Normal float exposes the complete standard LaTeX h/t/b/p placement set. Exact [H] requires the float package."));

	auto * positions = new QWidget(placementCard);
	positions->setStyleSheet(QStringLiteral(
		"QToolButton:checked {"
		" color: #ffffff;"
		" background-color: #247da8;"
		" border: 1px solid #45b6e9;"
		" font-weight: 600;"
		"}"
		"QToolButton:checked:hover {"
		" background-color: #2b8dbc;"
		"}"
		"QToolButton:disabled {"
		" color: #69727d;"
		" background-color: #24292f;"
		" border-color: #353c44;"
		"}"));
	auto * positionsLayout = new QHBoxLayout(positions);
	positionsLayout->setContentsMargins(0, 0, 0, 0);
	positionsLayout->setSpacing(6);
	auto positionButton = [positions, positionsLayout](QString const & text,
		QString const & tooltip) {
		auto * button = new QToolButton(positions);
		button->setText(text);
		button->setCheckable(true);
		button->setToolTip(tooltip);
		button->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Preferred);
		positionsLayout->addWidget(button);
		return button;
	};
	auto * here = positionButton(qt_("Here (h)"),
		qt_("Try the source location. LaTeX adds top placement when h is the only selected position."));
	auto * top = positionButton(qt_("Top (t)"),
		qt_("Allow the top of a text page at or after the figure's source anchor."));
	auto * bottom = positionButton(qt_("Bottom (b)"),
		qt_("Allow the bottom of a text page. Standard full-width figure* floats do not support this position."));
	auto * floatPage = positionButton(qt_("Float page (p)"),
		qt_("Allow a page containing floats without normal text."));
	auto * relaxLimits = new QCheckBox(qt_("Relax LaTeX float limits (!)"), placementCard);
	relaxLimits->setToolTip(qt_("Ignore most per-page float-count and float-fraction limits. This does not mean 'place here'."));

	auto * alignment = new WheelSafeComboBox(placementCard);
	alignment->addItem(qt_("Document default"), QStringLiteral("document"));
	alignment->addItem(qt_("Left"), QStringLiteral("left"));
	alignment->addItem(qt_("Centered"), QStringLiteral("center"));
	alignment->addItem(qt_("Right"), QStringLiteral("right"));
	auto canonicalPlacement = [](QString value) {
		if (value == QStringLiteral("document") || value == QStringLiteral("H"))
			return value;
		bool const relaxed = value.contains(QLatin1Char('!'));
		QString result;
		if (relaxed)
			result += QLatin1Char('!');
		for (QChar const code : {QLatin1Char('h'), QLatin1Char('t'),
		     QLatin1Char('b'), QLatin1Char('p')})
			if (value.contains(code))
				result += code;
		return result;
	};
	QString initialPlacement = canonicalPlacement(toqstr(values.placement));
	if (initialPlacement == QStringLiteral("H")) {
		placementMode->setCurrentIndex(placementMode->findData(QStringLiteral("exact")));
	} else if (initialPlacement.isEmpty() || initialPlacement == QStringLiteral("document")) {
		placementMode->setCurrentIndex(placementMode->findData(QStringLiteral("document")));
	} else {
		placementMode->setCurrentIndex(placementMode->findData(QStringLiteral("float")));
		relaxLimits->setChecked(initialPlacement.contains(QLatin1Char('!')));
		here->setChecked(initialPlacement.contains(QLatin1Char('h')));
		top->setChecked(initialPlacement.contains(QLatin1Char('t')));
		bottom->setChecked(initialPlacement.contains(QLatin1Char('b')));
		floatPage->setChecked(initialPlacement.contains(QLatin1Char('p')));
	}
	alignment->setCurrentIndex(qMax(0, alignment->findData(toqstr(values.alignment))));
	placementForm->addRow(qt_("Mode:"), placementMode);
	placementForm->addRow(qt_("Allowed positions:"), positions);
	placementForm->addRow(QString(), relaxLimits);
	placementForm->addRow(qt_("Alignment:"), alignment);
	placementLayout->addLayout(placementForm);
	auto * resetPlacement = new QToolButton(placementCard);
	resetPlacement->setText(qt_("Reset placement to document default"));
	resetPlacement->setToolTip(qt_("Reset placement mode, allowed positions, relaxed limits, and alignment."));
	placementLayout->addWidget(resetPlacement, 0, Qt::AlignLeft);
	auto * advanced = new QLabel(qt_("Advanced crop, rotation and graphics options remain available from the context menu."), placementCard);
	advanced->setWordWrap(true);
	advanced->setStyleSheet(QStringLiteral("color: #7dbbd8;"));
	placementLayout->addWidget(advanced);
	leftLayout->addWidget(placementCard);

	QVBoxLayout * codeLayout = nullptr;
	QFrame * codeCard = card(qt_("Generated LaTeX"), left, codeLayout);
	auto * codeHeader = new QHBoxLayout;
	auto * readOnly = new QLabel(qt_("Read only"), codeCard);
	readOnly->setStyleSheet(QStringLiteral("color: #9aa3ad;"));
	auto * copy = new QToolButton(codeCard);
	copy->setText(qt_("Copy"));
	codeHeader->addWidget(readOnly);
	codeHeader->addStretch(1);
	codeHeader->addWidget(copy);
	codeLayout->addLayout(codeHeader);
	auto * code = new QPlainTextEdit(codeCard);
	code->setReadOnly(true);
	code->setMinimumHeight(190);
	code->setFont(QFontDatabase::systemFont(QFontDatabase::FixedFont));
	new LatexHighlighter(code->document());
	codeLayout->addWidget(code);
	leftLayout->addWidget(codeCard);
	leftLayout->addStretch(1);
	leftScroll->setWidget(left);

	auto * preview = new FigurePdfView(splitter);
	splitter->addWidget(leftScroll);
	splitter->addWidget(preview);
	splitter->setStretchFactor(0, 43);
	splitter->setStretchFactor(1, 57);
	splitter->setSizes({600, 800});
	if (QSplitterHandle * handle = splitter->handle(1)) {
		handle->setMouseTracking(true);
		handle->setAttribute(Qt::WA_Hover, true);
	}
	outer->addWidget(splitter, 1);

	auto * footer = new QFrame(&dialog);
	footer->setObjectName(QStringLiteral("figureHeader"));
	auto * footerLayout = new QHBoxLayout(footer);
	footerLayout->setContentsMargins(16, 10, 16, 10);
	auto * compatibility = new QLabel(footer);
	compatibility->setStyleSheet(QStringLiteral("color: #d99a35;"));
	footerLayout->addWidget(compatibility);
	footerLayout->addStretch(1);
	auto * cancel = new QPushButton(qt_("Cancel"), footer);
	auto * apply = new QPushButton(qt_("Apply figure"), footer);
	apply->setObjectName(QStringLiteral("figureApply"));
	apply->setDefault(true);
	footerLayout->addWidget(cancel);
	footerLayout->addWidget(apply);
	footerLayout->addWidget(new QSizeGrip(footer), 0, Qt::AlignBottom | Qt::AlignRight);
	outer->addWidget(footer);

	if (values.width == 100)
		(values.wide ? fullMode : columnMode)->setChecked(true);
	else
		customMode->setChecked(true);

	auto collect = [values, caption, label, modes, width, editorScale,
		wide, placementMode, here, top, bottom, floatPage, relaxLimits,
		alignment]() {
		FigureDialogValues draft = values;
		draft.caption = caption->text();
		draft.label = label->text();
		int const mode = modes->checkedId();
		draft.width = mode == 2 ? width->value() : 100;
		draft.editor_scale = editorScale->value();
		draft.wide = mode == 1 || (mode == 2 && wide->isChecked());
		QString const placementKind = placementMode->currentData().toString();
		QString placementValue;
		if (placementKind == QStringLiteral("document")) {
			placementValue = QStringLiteral("document");
		} else if (placementKind == QStringLiteral("exact")) {
			placementValue = QStringLiteral("H");
		} else {
			if (relaxLimits->isChecked())
				placementValue += QLatin1Char('!');
			if (here->isChecked()) placementValue += QLatin1Char('h');
			if (top->isChecked()) placementValue += QLatin1Char('t');
			if (bottom->isChecked()) placementValue += QLatin1Char('b');
			if (floatPage->isChecked()) placementValue += QLatin1Char('p');
			if (placementValue.isEmpty() || placementValue == QStringLiteral("!"))
				placementValue = draft.wide ? QStringLiteral("tp") : QStringLiteral("tbp");
		}
		draft.placement = fromqstr(placementValue);
		draft.alignment = fromqstr(alignment->currentData().toString());
		return draft;
	};

	auto syncCompatibility = [&]() {
		int const mode = modes->checkedId();
		widthControl->setEnabled(mode == 2);
		QString placementKind = placementMode->currentData().toString();
		if (mode == 0) {
			QSignalBlocker blocker(wide);
			wide->setChecked(false);
			wide->setEnabled(false);
		} else if (mode == 1) {
			QSignalBlocker blocker(wide);
			wide->setChecked(true);
			wide->setEnabled(false);
		} else {
			bool const exact = placementKind == QStringLiteral("exact");
			if (exact) {
				QSignalBlocker blocker(wide);
				wide->setChecked(false);
			}
			wide->setEnabled(!exact);
		}
		bool const fullWidth = wide->isChecked();
		auto * placementModel = qobject_cast<QStandardItemModel *>(placementMode->model());
		int const exactIndex = placementMode->findData(QStringLiteral("exact"));
		if (placementModel && exactIndex >= 0 && placementModel->item(exactIndex)) {
			placementModel->item(exactIndex)->setEnabled(!fullWidth);
			placementModel->item(exactIndex)->setToolTip(fullWidth
				? qt_("Exact [H] is incompatible with a two-column-wide figure*.")
				: qt_("Force the figure at the source location. Requires the float package."));
		}
		if (fullWidth && placementKind == QStringLiteral("exact")) {
			QSignalBlocker blocker(placementMode);
			placementMode->setCurrentIndex(placementMode->findData(QStringLiteral("float")));
			placementKind = QStringLiteral("float");
		}
		bool const floating = placementKind == QStringLiteral("float");
		here->setEnabled(floating && !fullWidth);
		bottom->setEnabled(floating && !fullWidth);
		top->setEnabled(floating);
		floatPage->setEnabled(floating);
		relaxLimits->setEnabled(floating);
		if (fullWidth) {
			QSignalBlocker blockHere(here);
			QSignalBlocker blockBottom(bottom);
			here->setChecked(false);
			bottom->setChecked(false);
		}
		if (floating && !here->isChecked() && !top->isChecked()
		    && !bottom->isChecked() && !floatPage->isChecked()) {
			QSignalBlocker blockTop(top);
			QSignalBlocker blockPage(floatPage);
			top->setChecked(true);
			floatPage->setChecked(true);
		}
		if (floating && here->isChecked() && !top->isChecked()
		    && !bottom->isChecked() && !floatPage->isChecked()) {
			QSignalBlocker blockTop(top);
			top->setChecked(true);
		}
		here->setToolTip(fullWidth
			? qt_("Here placement is unavailable for a two-column-wide figure*.")
			: qt_("Try the source location. LaTeX adds top placement when h is the only selected position."));
		bottom->setToolTip(fullWidth
			? qt_("Bottom placement for figure* requires nonstandard packages such as stfloats or dblfloatfix, so it is disabled here.")
			: qt_("Allow the bottom of a text page."));
		if (fullWidth)
			compatibility->setText(qt_("Full-width figures use figure*. Standard LaTeX permits top and float-page placement; here, bottom, and exact [H] remain visible but are disabled."));
		else if (placementKind == QStringLiteral("exact"))
			compatibility->setText(qt_("Exact [H] disables floating and requires the float package. It cannot span both columns."));
		else if (placementKind == QStringLiteral("document"))
			compatibility->setText(qt_("The document and class defaults control placement. Choose Normal float to combine h, t, b, p, and ! explicitly."));
		else
			compatibility->setText(qt_("Selected h/t/b/p positions are combined directly; ! relaxes limits but never moves a figure before its source anchor."));
	};
	syncCompatibility();

	WorkbenchContext const context = readWorkbenchContext();
	auto * network = new QNetworkAccessManager(&dialog);
	auto * debounce = new QTimer(&dialog);
	debounce->setSingleShot(true);
	debounce->setInterval(650);
	auto const requestState = std::make_shared<FigurePreviewRequestState>();
	auto const startPreview = std::make_shared<std::function<void()>>();
	QPointer<QLabel> const statusGuard(status);
	QPointer<QPlainTextEdit> const codeGuard(code);
	QPointer<QCheckBox> const autoPreviewGuard(autoPreview);
	QPointer<FigurePdfView> const previewGuard(preview);

	auto setStatus = [statusGuard](QString const & text, QString const & color) {
		if (!statusGuard)
			return;
		statusGuard->setText(text);
		statusGuard->setStyleSheet(QStringLiteral("color: %1; font-weight: 600;").arg(color));
	};

	*startPreview = [requestState, startPreview, collect, preview_builder, context,
		codeGuard, autoPreviewGuard, previewGuard, network, setStatus]() {
		if (requestState->closing || !codeGuard || !autoPreviewGuard || !previewGuard)
			return;
		FigureDialogValues const draft = collect();
		QByteArray source;
		QString rootTex;
		QString latex;
		QString error;
		bool const ready = preview_builder
			&& preview_builder(draft, source, rootTex, latex, error);
		if (latex.isEmpty())
			latex = makeFigureLatex(draft);
		codeGuard->setPlainText(latex);
		if (!autoPreviewGuard->isChecked() || !preview_builder)
			return;
		if (!ready) {
			setStatus(qt_("Preview unavailable"), QStringLiteral("#d99a35"));
			previewGuard->showError(error.isEmpty() ? qt_("Unable to prepare the temporary source snapshot.") : error);
			return;
		}
		if (!context.valid) {
			setStatus(qt_("Open through Workbench to preview"), QStringLiteral("#d99a35"));
			previewGuard->showError(qt_("The PDF preview requires a Workbench authoring context."));
			return;
		}
		if (requestState->requestRunning) {
			requestState->requestPending = true;
			return;
		}
		requestState->requestRunning = true;
		requestState->requestPending = false;
		quint64 const version = requestState->desiredVersion;
		setStatus(qt_("Compiling preview"), QStringLiteral("#58b8e8"));
		previewGuard->showLoading();
		QJsonObject snapshot;
		snapshot.insert(QStringLiteral("encoding"), QStringLiteral("base64"));
		snapshot.insert(QStringLiteral("rootTexFile"), rootTex);
		snapshot.insert(QStringLiteral("contentBase64"), QString::fromLatin1(source.toBase64()));
		QJsonObject body;
		body.insert(QStringLiteral("sourceSnapshot"), snapshot);
		body.insert(QStringLiteral("trigger"), QStringLiteral("figure-preview"));
		QString base = context.baseUrl;
		while (base.endsWith(QLatin1Char('/'))) base.chop(1);
		QUrl const url(base + QStringLiteral("/api/native/launches/")
			+ QString::fromLatin1(QUrl::toPercentEncoding(context.launchId))
			+ QStringLiteral("/figure-preview"));
		QNetworkRequest request(url);
		request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
		request.setRawHeader("X-LyX-Workbench-Capability", context.capability);
		QNetworkReply * reply = network->post(request, QJsonDocument(body).toJson(QJsonDocument::Compact));
		requestState->activeReply = reply;
		QObject::connect(reply, &QNetworkReply::finished, network,
			[requestState, startPreview, reply, version, draft, previewGuard, setStatus]() {
			requestState->requestRunning = false;
			requestState->activeReply.clear();
			QByteArray const payload = reply->readAll();
			int const http = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
			QNetworkReply::NetworkError const networkError = reply->error();
			QString const networkReason = reply->errorString();
			reply->deleteLater();
			if (requestState->closing)
				return;

			if (version != requestState->desiredVersion) {
				if (requestState->requestPending && *startPreview)
					QTimer::singleShot(0, previewGuard, [startPreview]() {
						if (*startPreview) (*startPreview)();
					});
				return;
			}

			auto showFailure = [previewGuard, setStatus](QString const & category, QString const & detail) {
				setStatus(qt_("Preview failed"), QStringLiteral("#e06c75"));
				if (previewGuard)
					previewGuard->showError(QStringLiteral("%1: %2").arg(category, detail));
			};

			if (networkError != QNetworkReply::NoError) {
				showFailure(qt_("Network failure"),
					networkReason.isEmpty()
						? QStringLiteral("network error %1").arg(int(networkError))
						: networkReason);
			} else {
				QJsonParseError parseError;
				QJsonDocument const document = QJsonDocument::fromJson(payload, &parseError);
				bool const validJson = parseError.error == QJsonParseError::NoError && document.isObject();
				QJsonObject const response = validJson ? document.object() : QJsonObject();
				QJsonObject const errorObject = response.value(QStringLiteral("error")).toObject();
				QStringList errorDetails;
				QString const errorCode = errorObject.value(QStringLiteral("code")).toString();
				QString const errorMessage = errorObject.value(QStringLiteral("message")).toString();
				QString const errorReason = response.value(QStringLiteral("reason")).toString(
					errorObject.value(QStringLiteral("reason")).toString());
				if (!errorCode.isEmpty()) errorDetails << QStringLiteral("code=%1").arg(errorCode);
				if (!errorMessage.isEmpty()) errorDetails << QStringLiteral("message=%1").arg(errorMessage);
				if (!errorReason.isEmpty()) errorDetails << QStringLiteral("reason=%1").arg(errorReason);
				QString const workbenchError = errorDetails.join(QStringLiteral("; "));
				QString const resultStatus = response.value(QStringLiteral("status")).toString();

				if (http < 200 || http >= 300) {
					showFailure(QStringLiteral("Workbench HTTP %1").arg(http),
						workbenchError.isEmpty() ? QStringLiteral("request failed") : workbenchError);
				} else if (!validJson) {
					showFailure(qt_("JSON response failure"),
						parseError.error == QJsonParseError::NoError
							? QStringLiteral("response is not an object")
							: parseError.errorString());
				} else if (resultStatus != QStringLiteral("ready")) {
					QString detail = workbenchError;
					if (detail.isEmpty()) detail = QStringLiteral("status=%1").arg(
						resultStatus.isEmpty() ? QStringLiteral("missing") : resultStatus);
					showFailure(qt_("Workbench preview failure"), detail);
				} else {
					QJsonObject const generation = response.value(QStringLiteral("generatedRevision")).toObject();
					QString const pdfPath = generation.value(QStringLiteral("pdfPath")).toString();
					if (pdfPath.isEmpty()) {
						showFailure(qt_("Missing PDF"), QStringLiteral("generatedRevision.pdfPath is empty"));
					} else if (!QFileInfo::exists(pdfPath)) {
						showFailure(qt_("Local PDF failure"), QStringLiteral("PDF does not exist: %1").arg(pdfPath));
					} else if (!previewGuard || !previewGuard->loadPdf(pdfPath, draft.caption)) {
						showFailure(qt_("Local PDF load failure"), QStringLiteral("unable to load PDF: %1").arg(pdfPath));
					} else {
						setStatus(qt_("Preview current"), QStringLiteral("#7fd38b"));
					}
				}
			}
			if (requestState->requestPending && *startPreview)
				QTimer::singleShot(0, previewGuard, [startPreview]() {
					if (*startPreview) (*startPreview)();
				});
		});
	};

	auto schedule = [requestState, syncCompatibility, collect, preview_builder,
		codeGuard, autoPreviewGuard, debounce]() {
		++requestState->desiredVersion;
		syncCompatibility();
		FigureDialogValues const draft = collect();
		QString latex;
		if (preview_builder) {
			QByteArray ignoredSource;
			QString ignoredRoot;
			QString ignoredError;
			preview_builder(draft, ignoredSource, ignoredRoot, latex, ignoredError);
		}
		if (codeGuard)
			codeGuard->setPlainText(latex.isEmpty() ? makeFigureLatex(draft) : latex);
		if (autoPreviewGuard && autoPreviewGuard->isChecked())
			debounce->start();
	};
	if (source_replacement) {
		auto replaceSource = [&dialog, file, subtitle, values, source_replacement, schedule]
			(QString const & selected, FigureReplacementMode mode) {
				QString error;
				if (!source_replacement(selected, mode, error)) {
					if (error.isEmpty())
						error = qt_("LyX could not replace the figure source.");
					if (mode == FigureReplacementMode::Immediate)
						subtitle->setText(error);
					else
						QMessageBox::critical(&dialog, qt_("Replace Figure Source"), error);
					return false;
				}
				file->setText(qt_("%1  (source replaced)").arg(values.file_name));
				subtitle->setText((mode == FigureReplacementMode::Immediate
					? qt_("%1 | PDF source replaced")
					: qt_("%1 | replacement pending Apply")).arg(values.file_name));
				schedule();
				return true;
			};
		if (QFileInfo(values.file_name).suffix().compare(QLatin1String("pdf"),
			Qt::CaseInsensitive) == 0)
			preview->enablePdfReplacement([replaceSource](QString const & selected) {
				return replaceSource(selected, FigureReplacementMode::Immediate);
			});

		QObject::connect(file, &QPushButton::clicked, &dialog,
			[&dialog, values, replaceSource]() {
				QString const suffix = QFileInfo(values.file_name).suffix().toLower();
				QStringList patterns;
				if (suffix == QStringLiteral("jpg") || suffix == QStringLiteral("jpeg"))
					patterns << QStringLiteral("*.jpg") << QStringLiteral("*.jpeg");
				else if (suffix == QStringLiteral("tif") || suffix == QStringLiteral("tiff"))
					patterns << QStringLiteral("*.tif") << QStringLiteral("*.tiff");
				else if (!suffix.isEmpty())
					patterns << QStringLiteral("*.%1").arg(suffix);
				QString const filter = patterns.isEmpty()
					? qt_("Figure files (*)")
					: qt_("Matching figure files (%1)").arg(patterns.join(QLatin1Char(' ')));
				QString const selected = QFileDialog::getOpenFileName(&dialog,
					qt_("Replace Figure Source"), QString(), filter);
				if (!selected.isEmpty())
					replaceSource(selected, FigureReplacementMode::PendingApply);
			});
	}

	for (QAbstractButton * button : modes->buttons())
		QObject::connect(button, &QAbstractButton::clicked, &dialog, schedule);
	QObject::connect(caption, &QLineEdit::textChanged, &dialog, schedule);
	QObject::connect(label, &QLineEdit::textChanged, &dialog, schedule);
	QObject::connect(width, qOverload<int>(&QSpinBox::valueChanged), &dialog, schedule);
	QObject::connect(editorScale, qOverload<int>(&QSpinBox::valueChanged), &dialog,
		[editor_scale_preview](int value) {
			if (editor_scale_preview)
				editor_scale_preview(value);
		});
	QObject::connect(wide, &QCheckBox::toggled, &dialog, schedule);
	QObject::connect(placementMode, qOverload<int>(&QComboBox::currentIndexChanged), &dialog, schedule);
	for (QToolButton * button : {here, top, bottom, floatPage})
		QObject::connect(button, &QToolButton::toggled, &dialog, schedule);
	QObject::connect(relaxLimits, &QCheckBox::toggled, &dialog, schedule);
	QObject::connect(alignment, qOverload<int>(&QComboBox::currentIndexChanged), &dialog, schedule);
	QObject::connect(resetPlacement, &QToolButton::clicked, &dialog,
		[placementMode, here, top, bottom, floatPage, relaxLimits,
		 alignment, schedule]() {
			QSignalBlocker blockMode(placementMode);
			QSignalBlocker blockHere(here);
			QSignalBlocker blockTop(top);
			QSignalBlocker blockBottom(bottom);
			QSignalBlocker blockPage(floatPage);
			QSignalBlocker blockRelax(relaxLimits);
			QSignalBlocker blockAlignment(alignment);
			placementMode->setCurrentIndex(
				placementMode->findData(QStringLiteral("document")));
			here->setChecked(false);
			top->setChecked(false);
			bottom->setChecked(false);
			floatPage->setChecked(false);
			relaxLimits->setChecked(false);
			alignment->setCurrentIndex(
				alignment->findData(QStringLiteral("document")));
			schedule();
		});
	QObject::connect(autoPreview, &QCheckBox::toggled, &dialog,
		[requestState, debounce, setStatus](bool enabled) {
		if (enabled) debounce->start(0);
		else {
			requestState->requestPending = false;
			setStatus(qt_("Auto preview paused"), QStringLiteral("#9aa3ad"));
		}
	});
	QObject::connect(debounce, &QTimer::timeout, &dialog, [startPreview]() {
		if (*startPreview) (*startPreview)();
	});
	QObject::connect(&dialog, &QDialog::finished, &dialog,
		[requestState, startPreview, debounce](int) {
			requestState->closing = true;
			++requestState->desiredVersion;
			debounce->stop();
			if (requestState->activeReply)
				requestState->activeReply->abort();
			*startPreview = {};
		});
	QObject::connect(copy, &QToolButton::clicked, &dialog,
		[code]() { QApplication::clipboard()->setText(code->toPlainText()); });
	QObject::connect(cancel, &QPushButton::clicked, &dialog, &QDialog::reject);
	QObject::connect(apply, &QPushButton::clicked, &dialog, &QDialog::accept);

	schedule();
	if (preview_builder)
		debounce->start(0);
	if (dialog.exec() != QDialog::Accepted) {
		if (editor_scale_preview)
			editor_scale_preview(values.editor_scale);
		if (source_rollback) {
			QString error;
			if (!source_rollback(error))
				QMessageBox::critical(view, qt_("Restore Figure Source"),
					error.isEmpty() ? qt_("LyX could not restore the original figure source.") : error);
		}
		return false;
	}
	values = collect();
	return true;
}

} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

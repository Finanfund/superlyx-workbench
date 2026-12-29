// -*- C++ -*-

#include "PdfPreviewDivider.h"

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include <QApplication>
#include <QCursor>
#include <QDockWidget>
#include <QFutureWatcher>
#include <QImage>
#include <QKeyEvent>
#include <QLayoutItem>
#include <QMainWindow>
#include <QMouseEvent>
#include <QPainter>
#include <QPixmap>
#include <QPromise>
#include <QStyle>
#include <QtConcurrentRun>

#include <array>
#include <numeric>
#include <utility>

namespace lyx {
namespace frontend {

struct DividerBlurFrames {
	QImage editor;
	QImage preview;
};

class DividerBlurPane : public QWidget {
public:
	explicit DividerBlurPane(QWidget & parent) : QWidget(&parent)
	{
		setObjectName(QStringLiteral("superLyxDividerBlur"));
		setAttribute(Qt::WA_TransparentForMouseEvents);
		setAttribute(Qt::WA_OpaquePaintEvent);
	}

	void setSnapshot(QImage image)
	{
		snapshot_ = QPixmap::fromImage(std::move(image));
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.setRenderHint(QPainter::SmoothPixmapTransform);
		painter.drawPixmap(rect(), snapshot_);
	}

private:
	QPixmap snapshot_;
};

namespace {

class DividerGuide : public QWidget {
public:
	explicit DividerGuide(QWidget & parent) : QWidget(&parent)
	{
		setObjectName(QStringLiteral("superLyxDividerGuide"));
		setAttribute(Qt::WA_TransparentForMouseEvents);
		setAttribute(Qt::WA_OpaquePaintEvent);
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.fillRect(rect(), QColor(26, 29, 34));
		painter.fillRect(rect().adjusted(1, 0, -1, 0), palette().highlight());
	}
};


QImage snapshotPane(QWidget & pane, qreal scale)
{
	if (pane.size().isEmpty())
		return {};
	QSize const size(qMax(1, qRound(pane.width() * scale)),
	                 qMax(1, qRound(pane.height() * scale)));
	QImage snapshot(size, QImage::Format_RGB32);
	if (snapshot.isNull())
		return {};
	snapshot.fill(pane.palette().color(QPalette::Window));
	QPainter painter(&snapshot);
	painter.scale(qreal(size.width()) / pane.width(), qreal(size.height()) / pane.height());
	pane.render(&painter);
	return snapshot;
}


QImage gaussianPass(QImage const & source, bool vertical,
                    QPromise<DividerBlurFrames> const & job)
{
	if (source.isNull() || job.isCanceled())
		return {};

	// Integer samples of exp(-x*x / (2 * sigma*sigma)), with sigma = 2 snapshot pixels.
	constexpr std::array<int, 11> weights{11, 35, 83, 155, 226, 256, 226, 155, 83, 35, 11};
	int const weightSum = std::accumulate(weights.begin(), weights.end(), 0);
	int const radius = int(weights.size()) / 2;
	int const width = source.width();
	int const height = source.height();
	QImage result(source.size(), QImage::Format_RGB32);
	if (result.isNull())
		return {};
	for (int y = 0; y < height; ++y) {
		if (job.isCanceled())
			return {};
		std::array<QRgb const *, weights.size()> rows;
		for (int sample = 0; sample < int(weights.size()); ++sample) {
			int const row = vertical ? qBound(0, y + sample - radius, height - 1) : y;
			rows[sample] = reinterpret_cast<QRgb const *>(source.constScanLine(row));
		}
		auto * output = reinterpret_cast<QRgb *>(result.scanLine(y));
		for (int x = 0; x < width; ++x) {
			int red = 0, green = 0, blue = 0;
			for (int sample = 0; sample < int(weights.size()); ++sample) {
				int const column = vertical ? x : qBound(0, x + sample - radius, width - 1);
				QRgb const pixel = rows[sample][column];
				red += weights[sample] * qRed(pixel);
				green += weights[sample] * qGreen(pixel);
				blue += weights[sample] * qBlue(pixel);
			}
			output[x] = qRgb((red + weightSum / 2) / weightSum,
			                 (green + weightSum / 2) / weightSum,
			                 (blue + weightSum / 2) / weightSum);
		}
	}
	return result;
}


void blurSnapshots(QPromise<DividerBlurFrames> & job, DividerBlurFrames frames)
{
	frames.editor = gaussianPass(gaussianPass(frames.editor, false, job), true, job);
	frames.preview = gaussianPass(gaussianPass(frames.preview, false, job), true, job);
	if (!frames.editor.isNull() && !frames.preview.isNull())
		job.addResult(std::move(frames));
}

} // namespace

PdfPreviewDivider::PdfPreviewDivider(QMainWindow & window, QDockWidget & preview,
                                     QWidget & edgeControls)
	: QObject(&preview), window_(window), preview_(preview), edgeControls_(&edgeControls)
{
	window_.installEventFilter(this);
	connect(&preview_, &QDockWidget::dockLocationChanged, this, &PdfPreviewDivider::cancelDrag);
	connect(&preview_, &QDockWidget::topLevelChanged, this, &PdfPreviewDivider::cancelDrag);
	connect(&preview_, &QDockWidget::visibilityChanged, this, &PdfPreviewDivider::cancelDrag);
}


PdfPreviewDivider::~PdfPreviewDivider()
{
	cancelDrag();
	delete editorBlur_;
	delete previewBlur_;
	delete indicator_;
}


bool PdfPreviewDivider::startDrag(QMouseEvent const & event)
{
	if (event.button() != Qt::LeftButton || !preview_.isVisible() || preview_.isFloating())
		return false;

	QWidget * editor = window_.centralWidget();
	Qt::DockWidgetArea const area = window_.dockWidgetArea(&preview_);
	if (!editor || !editor->isVisible()
	    || (area != Qt::LeftDockWidgetArea && area != Qt::RightDockWidgetArea))
		return false;

	bool const left = area == Qt::LeftDockWidgetArea;
	QRect const editorRect = editor->geometry();
	QRect const previewRect = preview_.geometry();
	int const top = qMax(editorRect.top(), previewRect.top());
	int const bottom = qMin(editorRect.bottom(), previewRect.bottom());
	int const extent = window_.style()->pixelMetric(QStyle::PM_DockWidgetSeparatorExtent, nullptr, &window_);
	int const x = left ? editorRect.left() - extent : editorRect.right() + 1;
	QRect const separator(x, top, extent, bottom - top + 1);
	QPoint const position = event.position().toPoint();
	// Qt widens the hit target when the visible separator is one pixel wide.
	QRect const hitTarget = extent == 1 ? separator.adjusted(-2, -2, 2, 2) : separator;
	if (separator.isEmpty() || !hitTarget.contains(position) || !window_.isSeparator(position))
		return false;

	QWidgetItem const editorItem(editor);
	QWidgetItem const previewItem(&preview_);
	int const startWidth = previewRect.width();
	int const availableWidth = startWidth + editorRect.width();
	int const minWidth = qMax(1, qMax(previewItem.minimumSize().width(),
	                                 availableWidth - editorItem.maximumSize().width()));
	int const maxWidth = qMin(previewItem.maximumSize().width(),
	                          availableWidth - editorItem.minimumSize().width());
	int const indicatorWidth = 4;
	QRect const line(separator.center().x() - indicatorWidth / 2, top,
	                 indicatorWidth, separator.height());
	drag_ = Drag{editor, editorRect, previewRect, line,
	             edgeControls_ ? edgeControls_->pos() : QPoint(), position.x(), startWidth,
	             qMin(startWidth, minWidth), qMax(startWidth, maxWidth), left ? 1 : -1};
	if (!indicator_) {
		editorBlur_ = new DividerBlurPane(window_);
		previewBlur_ = new DividerBlurPane(window_);
		indicator_ = new DividerGuide(window_);
	}
	indicator_->setGeometry(line);
	indicator_->show();
	indicator_->raise();
	positionEdgeControls();
	qApp->installEventFilter(this);
	window_.grabMouse(QCursor(Qt::SplitHCursor));
	if (drag_)
		prepareBlur(*editor);
	return true;
}


void PdfPreviewDivider::prepareBlur(QWidget & editor)
{
	// A sample at 1/8 scale gives the Gaussian a 16 logical pixel sigma at
	// the starting divider position without increasing the convolution cost.
	qreal const scale = qMin(1.0 / 8.0, qMin(900.0 / (editor.width() + preview_.width()),
	                                        540.0 / qMax(editor.height(), preview_.height())));
	DividerBlurFrames frames{snapshotPane(editor, scale), snapshotPane(preview_, scale)};
	if (!drag_ || frames.editor.isNull() || frames.preview.isNull())
		return;
	auto * watcher = new QFutureWatcher<DividerBlurFrames>(this);
	blurWatcher_ = watcher;
	connect(watcher, &QFutureWatcher<DividerBlurFrames>::finished, this, [this, watcher] {
		if (blurWatcher_ != watcher)
			return;
		blurWatcher_ = nullptr;
		watcher->deleteLater();
		if (!drag_ || !drag_->editor || watcher->future().resultCount() == 0)
			return;
		DividerBlurFrames frames = watcher->result();
		editorBlur_->setSnapshot(std::move(frames.editor));
		previewBlur_->setSnapshot(std::move(frames.preview));
		positionBlurPanes();
		editorBlur_->show();
		previewBlur_->show();
		editorBlur_->raise();
		previewBlur_->raise();
		indicator_->raise();
		positionEdgeControls();
	});
	watcher->setFuture(QtConcurrent::run(blurSnapshots, std::move(frames)));
}


int PdfPreviewDivider::seamX() const
{
	return indicator_->x() + indicator_->width() / 2;
}


void PdfPreviewDivider::positionBlurPanes()
{
	QRect editor = drag_->editorRect;
	QRect preview = drag_->previewRect;
	int const seam = seamX();
	if (drag_->widthDirection > 0) {
		preview.setRight(seam - 1);
		editor.setLeft(seam);
	} else {
		editor.setRight(seam - 1);
		preview.setLeft(seam);
	}
	editorBlur_->setGeometry(editor);
	previewBlur_->setGeometry(preview);
}


void PdfPreviewDivider::positionEdgeControls()
{
	if (!edgeControls_ || !edgeControls_->isVisible())
		return;
	edgeControls_->move(qMax(0, seamX() - edgeControls_->width() / 2), drag_->edgeControlsStart.y());
	edgeControls_->raise();
}


int PdfPreviewDivider::targetWidth(int x) const
{
	return qBound(drag_->minimumWidth, drag_->startWidth + drag_->widthDirection * (x - drag_->startX),
	              drag_->maximumWidth);
}


void PdfPreviewDivider::cancelDrag()
{
	if (!drag_)
		return;
	QPoint const edgeControlsStart = drag_->edgeControlsStart;
	drag_.reset();
	qApp->removeEventFilter(this);
	if (auto * watcher = std::exchange(blurWatcher_, nullptr)) {
		watcher->cancel();
		watcher->deleteLater();
	}
	if (indicator_)
		indicator_->hide();
	if (editorBlur_) {
		editorBlur_->hide();
		editorBlur_->setSnapshot({});
	}
	if (previewBlur_) {
		previewBlur_->hide();
		previewBlur_->setSnapshot({});
	}
	if (edgeControls_)
		edgeControls_->move(edgeControlsStart);
	if (QWidget::mouseGrabber() == &window_)
		window_.releaseMouse();
}


bool PdfPreviewDivider::eventFilter(QObject * watched, QEvent * event)
{
	QEvent::Type const type = event->type();
	if (!drag_) {
		if (watched == &window_ && type == QEvent::MouseButtonPress
		    && startDrag(*static_cast<QMouseEvent *>(event))) {
			event->accept();
			return true;
		}
		return false;
	}

	if ((type == QEvent::ShortcutOverride || type == QEvent::KeyPress)
	    && static_cast<QKeyEvent *>(event)->key() == Qt::Key_Escape) {
		if (type == QEvent::KeyPress)
			cancelDrag();
		event->accept();
		return true;
	}

	if (watched == &window_ && (type == QEvent::WindowDeactivate || type == QEvent::UngrabMouse)) {
		cancelDrag();
		return false;
	}
#if QT_VERSION >= QT_VERSION_CHECK(6, 6, 0)
	if (watched == &window_ && type == QEvent::DevicePixelRatioChange) {
		cancelDrag();
		return false;
	}
#endif
	if ((watched == &window_ || watched == &preview_ || watched == drag_->editor.data())
	    && (type == QEvent::Hide || type == QEvent::Move || type == QEvent::Resize)) {
		cancelDrag();
		return false;
	}
	if (watched != &window_ || (type != QEvent::MouseMove && type != QEvent::MouseButtonRelease))
		return false;

	QMouseEvent const & mouse = *static_cast<QMouseEvent *>(event);
	if (type == QEvent::MouseMove) {
		if (mouse.buttons().testFlag(Qt::LeftButton)) {
			int const widthChange = targetWidth(mouse.position().toPoint().x()) - drag_->startWidth;
			indicator_->setGeometry(drag_->indicator.translated(drag_->widthDirection * widthChange, 0));
			if (editorBlur_->isVisible())
				positionBlurPanes();
			positionEdgeControls();
		} else {
			cancelDrag();
		}
	} else if (mouse.button() == Qt::LeftButton) {
		int const width = targetWidth(mouse.position().toPoint().x());
		bool const resize = width != drag_->startWidth;
		cancelDrag();
		if (resize)
			window_.resizeDocks({&preview_}, {width}, Qt::Horizontal);
	}
	event->accept();
	return true;
}

} // namespace frontend
} // namespace lyx
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

/**
 * \file GuiImage.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Angus Leeming
 * \author John Levon
 *
 * Full author contact details are available in file CREDITS.
 */

#include <config.h>
#include <math.h> /* ceil */

#include "GuiImage.h"
#include "GuiWorkArea.h"
#include "PdfPreviewRenderer.h"
#include "qt_helpers.h"

#include "graphics/GraphicsParams.h"

#include "support/debug.h"
#include "support/FileName.h"
#include "support/lstrings.h"       // ascii_lowercase

#include <QBuffer>
#include <QFile>
#include <QFileInfo>
#include <QPainter>
#include <QPdfDocument>
#include <QRectF>
#include <QTransform>
#include <QWidget>
#include <QtConcurrentRun>

#include <limits>
#include <utility>

using namespace std;
using namespace lyx::support;

namespace lyx {
namespace graphics {

/// Implement factory method defined in GraphicsImage.h
Image * newImage()
{
	return new GuiImage;
}


GuiImage::GuiImage() : is_transformed_(false)
{}


GuiImage::GuiImage(GuiImage const & other)
	: Image(other), original_(other.original_),
	transformed_(other.transformed_), raster_display_(other.raster_display_),
	is_transformed_(other.is_transformed_),
	fname_(other.fname_), is_pdf_(other.is_pdf_),
	pdf_params_(other.pdf_params_), pdf_source_(other.pdf_source_),
	pdf_pixels_(other.pdf_pixels_), pdf_layout_(other.pdf_layout_)
{}


Image * GuiImage::clone() const
{
	return new GuiImage(*this);
}


QImage const & GuiImage::image() const
{
	return is_transformed_ ? transformed_ : original_;
}


namespace {

QImage opaquePdfImage(QImage const & rendered, QRgb paper = 0)
{
	if (rendered.isNull())
		return QImage();
	QImage opaque(rendered.size(), QImage::Format_ARGB32_Premultiplied);
	opaque.fill(paper ? paper : qRgb(255, 255, 255));
	QPainter painter(&opaque);
	painter.drawImage(QPoint(0, 0), rendered);
	return opaque;
}


QImage renderPdfPage(QPdfDocument & document, QSize const & target, QRgb dark_paper,
	QRectF const & bounds, double angle);

QImage renderFigure(QByteArray source, QSize target, QRgb paper,
                    QRectF const & bounds = {}, double angle = 0.0)
{
	QBuffer input(&source);
	input.open(QIODevice::ReadOnly);
	QPdfDocument document;
	document.load(&input);
	if (document.pageCount() < 1)
		return {};
	return renderPdfPage(document, target, paper, bounds, angle);
}

void connectRenderUpdate(QFutureWatcher<QImage> * watcher, QWidget * viewport)
{
	auto * area = qobject_cast<frontend::GuiWorkArea *>(viewport->parentWidget());
	if (area && area->viewport() == viewport)
		QObject::connect(watcher, &QFutureWatcher<QImage>::finished,
			area, &frontend::GuiWorkArea::refreshGraphic, Qt::UniqueConnection);
	else
		QObject::connect(watcher, &QFutureWatcher<QImage>::finished,
			viewport, qOverload<>(&QWidget::update), Qt::UniqueConnection);
}

// Keep metadata-only PDF layout and actual bitmap scaling pixel-identical,
// including the density adjustment when a large image hits the raster limit.
QSize scaledSize(QSize size, unsigned int percent, double & ratio)
{
	QSizeF const requested = QSizeF(size) * (qreal(percent) / 100.0 * ratio);
	double const limit = std::numeric_limits<int>::max() / 4.0;
	if (!std::isfinite(ratio) || ratio <= 0
	    || requested.width() / ratio > limit || requested.height() / ratio > limit)
		return {};
	QSize const bounded = frontend::boundedPdfRasterSize(requested);
	if (!bounded.isEmpty())
		ratio = ratio * double(bounded.width()) / requested.width();
	return bounded;
}

} // namespace

QImage const & GuiImage::imageForDisplay(int width, int height,
		double pixel_ratio, QRgb dark_paper, QWidget * viewport) const
{
	if (width <= 0 || height <= 0)
		return image();

	double const dpr = std::isfinite(pixel_ratio) && pixel_ratio > 0 ? pixel_ratio : 1.0;
	double const pixel_width = std::ceil(width * dpr);
	double const pixel_height = std::ceil(height * dpr);
	if (!is_pdf_) {
		QImage const & layout = image();
		QImage const & source = !raster_display_.isNull()
			&& (pixel_width > layout.width() || pixel_height > layout.height())
			? raster_display_ : layout;
		if (!dark_paper || source.isNull())
			return source;
		if (display_source_ != source.cacheKey() || display_paper_ != dark_paper) {
			display_ = frontend::darkGraphicRaster(source, dark_paper);
			display_source_ = source.cacheKey();
			display_paper_ = dark_paper;
		}
		return display_.isNull() ? source : display_;
	}
	if (fname_.isEmpty())
		return image();

	QSize const target = frontend::boundedPdfRasterSize(QSizeF(pixel_width, pixel_height));
	if (target.isEmpty())
		return image();
	QImage const & cached = display_paper_ == dark_paper ? display_ : previous_pdf_display_;
	bool const same_paper = display_paper_ == dark_paper || previous_pdf_paper_ == dark_paper;
	if (same_paper && cached.width() >= target.width() && cached.height() >= target.height()) {
		double const cached_aspect = double(cached.width()) / cached.height();
		double const target_aspect = double(target.width()) / target.height();
		if (qAbs(cached_aspect - target_aspect) <= target_aspect * 0.01)
			return cached;
	}

	QImage const & fallback = same_paper && !cached.isNull() ? cached : image();
	if (viewport && pdf_render_) {
		// Let the next repaint request the latest size. Intermediate zooms
		// do not add jobs, and a failed target is not retried on every paint.
		if (!pdf_ready_) {
			connectRenderUpdate(pdf_render_.get(), viewport);
			return fallback;
		}
		if (pdf_render_target_ == target && pdf_render_paper_ == dark_paper)
			return fallback;
	}

	QRectF bounds;
	auto const & bb = pdf_params_.bb;
	if (!bb.empty())
		bounds = QRectF(QPointF(bb.xl.inBP(), bb.yb.inBP()),
			QPointF(bb.xr.inBP(), bb.yt.inBP()));
	auto const render = [source = pdf_source_, file = fname_, target, dark_paper,
	                    bounds, angle = pdf_params_.angle] {
		if (!source.isEmpty())
			return renderFigure(source, target, dark_paper, bounds, angle);
		QPdfDocument document;
		if (document.load(file) != QPdfDocument::Error::None || document.pageCount() < 1)
			return QImage();
		return renderPdfPage(document, target, dark_paper, bounds, angle);
	};
	pdf_render_.reset();
	if (viewport) {
		pdf_render_ = std::make_unique<QFutureWatcher<QImage>>();
		pdf_render_target_ = target;
		pdf_render_paper_ = dark_paper;
		pdf_ready_ = false;
		auto * watcher = pdf_render_.get();
		QObject::connect(watcher, &QFutureWatcher<QImage>::finished,
			watcher, [this, watcher, dark_paper] {
				pdf_ready_ = true;
				if (!watcher->isCanceled()) {
					QImage rendered = watcher->result();
					if (!rendered.isNull())
						cachePdfRaster(std::move(rendered), dark_paper);
				}
			});
		connectRenderUpdate(watcher, viewport);
		watcher->setFuture(QtConcurrent::run(render));
		return fallback;
	}

	QImage rendered = render();
	if (rendered.isNull())
		return fallback;
	cachePdfRaster(std::move(rendered), dark_paper);
	return display_;
}

void GuiImage::cachePdfRaster(QImage rendered, QRgb paper) const
{
	if (!display_.isNull() && display_paper_ != paper) {
		previous_pdf_display_ = std::move(display_);
		previous_pdf_paper_ = display_paper_;
	}
	display_ = std::move(rendered);
	display_paper_ = paper;
}

namespace {

QImage renderPdfPage(QPdfDocument & document, QSize const & target, QRgb dark_paper,
	QRectF const & bounds, double angle)
{
	QSizeF const page = document.pagePointSize(0);
	if (page.isEmpty())
		return {};

	QRectF crop(QPointF(0.0, 0.0), page);
	if (!bounds.isEmpty()) {
		QRectF const requested(bounds.x(), page.height() - bounds.bottom(),
			bounds.width(), bounds.height());
		QRectF const bounded = requested.intersected(crop);
		if (!bounded.isEmpty())
			crop = bounded;
	}

	QTransform rotation;
	rotation.rotate(-angle);
	QSizeF const rotated_points = rotation.mapRect(
		QRectF(QPointF(0.0, 0.0), crop.size())).size();
	double const render_scale = qMax(
		double(target.width()) / qMax(1.0, rotated_points.width()),
		double(target.height()) / qMax(1.0, rotated_points.height()));
	QSize const full_size = frontend::boundedPdfRasterSize(page * render_scale);
	if (full_size.isEmpty())
		return {};

	QImage full = document.render(0, full_size);
	if (full.isNull())
		return {};
	if (dark_paper) {
		frontend::PdfRasterProtection protection;
		if (frontend::mayContainPdfRaster(full, true))
			protection = frontend::pdfPageProtection(document, 0, true);
		frontend::applyDarkPdfColors(full, protection.mask, protection.size, {}, {}, dark_paper);
	}

	// The intermediate full page may have been downsampled. Map the crop
	// using its actual size, not the uncapped amplification of a tiny crop.
	double const scale_x = double(full.width()) / page.width();
	double const scale_y = double(full.height()) / page.height();
	QRect pixel_crop(
		qFloor(crop.left() * scale_x),
		qFloor(crop.top() * scale_y),
		qMax(1, qCeil(crop.width() * scale_x)),
		qMax(1, qCeil(crop.height() * scale_y)));
	pixel_crop = pixel_crop.intersected(full.rect());
	if (pixel_crop.isEmpty())
		return {};

	QImage rendered = full.copy(pixel_crop);
	if (!qFuzzyIsNull(angle))
		rendered = rendered.transformed(rotation, Qt::SmoothTransformation);
	if (rendered.size() != target)
		rendered = rendered.scaled(target, Qt::IgnoreAspectRatio,
			Qt::SmoothTransformation);
	return opaquePdfImage(rendered, dark_paper);
}

} // namespace

unsigned int GuiImage::width() const
{
	if (!pdf_layout_.isEmpty())
		return pdf_layout_.width();
	return static_cast<unsigned int>(ceil(is_transformed_ ?
		(transformed_.width() / transformed_.devicePixelRatio()) :
		(original_.width() / original_.devicePixelRatio())));
}


unsigned int GuiImage::height() const
{
	if (!pdf_layout_.isEmpty())
		return pdf_layout_.height();
	return static_cast<unsigned int>(ceil(is_transformed_ ?
		(transformed_.height() / transformed_.devicePixelRatio()) :
		(original_.height() / original_.devicePixelRatio())));
}


bool GuiImage::load(FileName const & filename)
{
	if (!original_.isNull() || !pdf_source_.isEmpty()) {
		LYXERR(Debug::GRAPHICS, "Image is loaded already!");
		return false;
	}
	fname_ = toqstr(filename.absFileName());
	is_pdf_ = QFileInfo(fname_).suffix().compare(QStringLiteral("pdf"),
		Qt::CaseInsensitive) == 0;
	return load();
}


bool GuiImage::load()
{
	if (is_pdf_) {
		// Measure and render the same snapshot, even if the backing file is
		// replaced or removed by a converter before the first paint.
		QBuffer input;
		QFile file(fname_);
		constexpr qint64 max_source_bytes = 8 * 1024 * 1024;
		if (file.open(QIODevice::ReadOnly)) {
			qint64 const size = file.size();
			if (size > 0 && size <= max_source_bytes) {
				QByteArray const bytes = file.read(size);
				if (bytes.size() == size) {
					input.setData(bytes);
					input.open(QIODevice::ReadOnly);
				}
			}
			file.close();
		}
		QPdfDocument document;
		if (input.isOpen())
			document.load(&input);
		else
			document.load(fname_);
		if (document.status() != QPdfDocument::Status::Ready || document.pageCount() < 1) {
			LYXERR(Debug::GRAPHICS, "Unable to open PDF image");
			return false;
		}

		QSizeF const points = document.pagePointSize(0);
		QSize const pixels = frontend::boundedPdfRasterSize(points);
		if (pixels.isEmpty())
			return false;
		// Skip the throwaway first-page raster during paragraph measurement.
		// Larger files retain the existing bounded raster fallback.
		if (input.isOpen()) {
			pdf_source_ = input.data();
			pdf_pixels_ = pixels;
			pdf_layout_ = pixels;
			return true;
		}
		QImage const rendered = document.render(0, pixels);
		if (rendered.isNull()) {
			LYXERR(Debug::GRAPHICS, "Unable to render first PDF page");
			return false;
		}

		// Keep a lightweight image for layout metrics. Painting uses an
		// adaptive vector rendering sized to the actual editor destination.
		original_ = opaquePdfImage(rendered);
		return true;
	}

	if (!original_.load(fname_)) {
		LYXERR(Debug::GRAPHICS, "Unable to open image");
		return false;
	}
	return true;
}


bool GuiImage::setPixmap(Params const & params)
{
	if (!params.display)
		return false;

	if (original_.isNull() && pdf_source_.isEmpty() && !load())
		return false;
	if (is_pdf_)
		pdf_params_ = params;
	display_ = QImage();
	display_source_ = 0;
	previous_pdf_display_ = QImage();
	pdf_render_.reset();
	if (!pdf_source_.isEmpty()) {
		// Preserve exactly the logical dimensions of the original scaling
		// path. Crops and rotations still use the native raster transforms.
		double ratio = params.pixel_ratio;
		if (params.bb.empty() && params.angle == 0 && std::isfinite(ratio) && ratio > 0) {
			QSize size = pdf_pixels_;
			if (params.scale != 100) {
				QSize const scaled = scaledSize(size, params.scale, ratio);
				if (!scaled.isEmpty())
					size = scaled;
			}
			pdf_layout_ = QSize(qCeil(size.width() / ratio), qCeil(size.height() / ratio));
			return true;
		}
		pdf_layout_ = {};
		original_ = renderFigure(pdf_source_, pdf_pixels_, 0);
		if (original_.isNull())
			return false;
	}

	original_.setDevicePixelRatio(params.pixel_ratio);

	raster_display_ = QImage();
	is_transformed_ = clip(params);
	is_transformed_ |= rotate(params);
	is_transformed_ |= scale(params);

	// Clear the pixmap to save some memory.
	if (is_transformed_)
		original_ = QImage();
	else
		transformed_ = QImage();

	return true;
}


bool GuiImage::clip(Params const & params)
{
	if (params.bb.empty())
		return false;
	QImage const & image = is_transformed_ ? transformed_ : original_;
	double const pixelRatio = image.devicePixelRatio();
	double const left = params.bb.xl.inBP();
	double const right = params.bb.xr.inBP();
	double const bottom = params.bb.yb.inBP();
	double const top = params.bb.yt.inBP();
	if (!std::isfinite(pixelRatio) || pixelRatio <= 0
	    || !std::isfinite(left) || !std::isfinite(right)
	    || !std::isfinite(bottom) || !std::isfinite(top))
		return false;
	double const width = (right - left) * pixelRatio;
	double const height = (top - bottom) * pixelRatio;
	// Validate before conversion: NaN, huge coordinates, and sub-pixel or
	// reversed boxes must not overflow int or request an unintended copy.
	if (!std::isfinite(width) || !std::isfinite(height)
	    || width < 1 || height < 1
	    || width > image.width() || height > image.height())
		return false;
	int const new_width = static_cast<int>(width);
	int const new_height = static_cast<int>(height);
	if (new_width == image.width() && new_height == image.height())
		return false;
	double const offset_y = image.height() > top ? image.height() - top : 0;
	double const minimum = std::numeric_limits<int>::min();
	double const maximum = std::numeric_limits<int>::max();
	if (left < minimum || left > maximum
	    || !std::isfinite(offset_y) || offset_y < minimum || offset_y > maximum
	    || left >= image.width() || left + new_width <= 0
	    || offset_y >= image.height() || offset_y + new_height <= 0)
		return false;
	transformed_ = image.copy(static_cast<int>(left), static_cast<int>(offset_y),
		new_width, new_height);
	return !transformed_.isNull();
}


bool GuiImage::rotate(Params const & params)
{
	if (params.angle == 0)
		return false;

	QImage const & image = is_transformed_ ? transformed_ : original_;
	QTransform m;
	m.rotate(- params.angle);
	transformed_ = image.transformed(m);
	return true;
}


bool GuiImage::scale(Params const & params)
{
	QImage const & image = is_transformed_ ? transformed_ : original_;

	if (params.scale == 100)
		return false;

	double pixelRatio = image.devicePixelRatio();
	QSize const bounded = scaledSize(image.size(), params.scale, pixelRatio);
	if (bounded.isEmpty())
		return false;
	// Keep source detail needed when a small layout occupies more physical pixels.
	if (!is_pdf_ && (bounded.width() < image.width() || bounded.height() < image.height())) {
		QSize const display_size = frontend::boundedPdfRasterSize(image.size());
		if (display_size == image.size())
			raster_display_ = image;
		else if (display_size.width() > bounded.width() || display_size.height() > bounded.height())
			raster_display_ = image.scaled(display_size, Qt::IgnoreAspectRatio,
				Qt::SmoothTransformation);
	}
	transformed_ = image.scaled(bounded, Qt::IgnoreAspectRatio,
		Qt::SmoothTransformation);
	transformed_.setDevicePixelRatio(pixelRatio);
	return !transformed_.isNull();
}

} // namespace graphics
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

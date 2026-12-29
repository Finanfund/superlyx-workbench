// -*- C++ -*-
/** Shared limits for temporary PDF preview bitmaps. */
#ifndef LYX_PDF_RENDER_LIMITS_H
#define LYX_PDF_RENDER_LIMITS_H

#include <QSizeF>
#include <QtGlobal>

#include <cmath>

namespace lyx {
namespace frontend {

constexpr qint64 pdfPagePixelBudget = 8LL * 1024 * 1024;
constexpr int pdfCacheBudgetKiB = 96 * 1024;

// Bound floating point dimensions BEFORE converting to integers. PDF page
// sizes, zoom, and crop amplification can otherwise overflow int or allocate
// an enormous intermediate image even when the final displayed image is small.
inline QSize boundedPdfRasterSize(QSizeF requested,
		qint64 pixelBudget = pdfPagePixelBudget)
{
	double width = requested.width();
	double height = requested.height();
	if (!std::isfinite(width) || !std::isfinite(height)
	    || width <= 0 || height <= 0 || pixelBudget < 1)
		return QSize();
	double const dimensionLimit = qMin<double>(8192, pixelBudget);
	double factor = qMin(1.0, dimensionLimit / qMax(width, height));
	width *= factor;
	height *= factor;
	double const pixels = width * height;
	if (pixels > pixelBudget) {
		factor = std::sqrt(double(pixelBudget) / pixels);
		width *= factor;
		height *= factor;
	}
	return QSize(qMax(1, int(std::floor(width))),
		qMax(1, int(std::floor(height))));
}

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

// -*- C++ -*-
#ifndef LYX_PDF_PREVIEW_COLORS_H
#define LYX_PDF_PREVIEW_COLORS_H

#include <QImage>
#include <QRect>
#include <QVector>

#include <algorithm>
#include <array>
#include <utility>

namespace lyx {
namespace frontend {

constexpr QRgb pdfDarkPaper = qRgb(46, 46, 46);
constexpr int pdfDarkColorInk = 222;
constexpr int pdfRasterProbeCell = 5;

enum class PdfDarkTint : uchar { Ink, WhiteFringe, PlotInk, ColorFringe, DiagramInk, Heatmap, Keep = 255 };

inline constexpr auto pdfDarkNeutralColors(QRgb paper)
{
	std::array<QRgb, 256> colors{};
	for (int gray = 0; gray < int(colors.size()); ++gray) {
		auto const channel = [gray](int paperChannel) {
			return 255 - ((255 - paperChannel) * gray + 127) / 255;
		};
		colors[gray] = qRgb(channel(qRed(paper)), channel(qGreen(paper)), channel(qBlue(paper))) & 0x00ffffff;
	}
	return colors;
}

inline constexpr auto pdfDarkNeutral = pdfDarkNeutralColors(pdfDarkPaper);

struct PdfDarkPalette {
	explicit PdfDarkPalette(QRgb background)
		: paper(background), paperLuma((54 * qRed(paper) + 183 * qGreen(paper) + 19 * qBlue(paper) + 128) / 256),
		  neutral(paper == pdfDarkPaper ? pdfDarkNeutral : pdfDarkNeutralColors(paper))
	{}

	QRgb const paper;
	int const paperLuma;
	std::array<QRgb, 256> const neutral;
};

inline bool isPdfWhite(QRgb color)
{
	return (color & 0x00ffffff) == 0x00ffffff;
}

inline bool isChromaticPdfPixel(QRgb pixel)
{
	auto const [low, high] = std::minmax({qRed(pixel), qGreen(pixel), qBlue(pixel)});
	return high - low >= 12;
}

inline bool mayContainPdfRaster(QImage const & image, bool protectScientificFigures = false)
{
	if (image.format() != QImage::Format_ARGB32)
		return true;
	// A filled patch can be an image; ordinary text and fine vector
	// strokes seldom contain a filled patch at this page-relative scale.
	int const step = qMax(1, qMax(image.width(), image.height()) / 120);
	for (int y = step; y + step < image.height(); y += step) {
		auto const * above = reinterpret_cast<QRgb const *>(image.constScanLine(y - step));
		auto const * middle = reinterpret_cast<QRgb const *>(image.constScanLine(y));
		auto const * below = reinterpret_cast<QRgb const *>(image.constScanLine(y + step));
		for (int x = step; x + step < image.width(); x += step) {
			if (qAlpha(middle[x]) < 160)
				continue;
			if (qAlpha(above[x - step]) >= 160 && qAlpha(above[x + step]) >= 160
			    && qAlpha(below[x - step]) >= 160 && qAlpha(below[x + step]) >= 160)
				return true;
			// A narrow colorbar can be solid along only one axis.
			if (protectScientificFigures && qAlpha(middle[x]) >= 240 && isChromaticPdfPixel(middle[x])
			    && ((qAlpha(middle[x - step]) >= 240 && isChromaticPdfPixel(middle[x - step]))
				|| (qAlpha(above[x]) >= 240 && isChromaticPdfPixel(above[x]))))
				return true;
		}
	}
	return false;
}

inline QRgb darkPdfColor(QRgb color, PdfDarkPalette const & palette, PdfDarkTint mode = PdfDarkTint::Ink)
{
	bool const diagram = mode == PdfDarkTint::DiagramInk;
	bool const heatmap = mode == PdfDarkTint::Heatmap;
	int const r = qRed(color);
	int const g = qGreen(color);
	int const b = qBlue(color);
	if (r == g && g == b && (!diagram || r == 0 || r == 255))
		return (color & 0xff000000) | palette.neutral[r];
	int const brightest = std::max({r, g, b});
	int const darkest = std::min({r, g, b});
	int const chroma = brightest - darkest;
	int const luma = (54 * r + 183 * g + 19 * b + 128) / 256;
	int const paper = palette.paperLuma;
	int const neutral = pdfDarkColorInk - ((pdfDarkColorInk - paper) * luma + 127) / 255;
	// Use one continuous lightness curve for both the field and its scale.
	// Only flat diagrams need a midtone boost for labels on pale fills.
	int target = neutral + qMax(0, 150 - neutral) * chroma / 255;
	if (heatmap)
		target = 255 - ((255 - paper) * luma + 127) / 255;
	else if (diagram)
		target = 255 - (255 - paper) * luma / 255
			+ qMin(112, 255 - paper) * luma * (255 - luma) / (255 * 255);
	// An equal scale and offset on all channels retains hue and avoids clipping.
	int scale = diagram || heatmap ? 256 : 205;
	if (brightest > luma)
		scale = qMin(scale, (255 - target) * 256 / (brightest - luma));
	if (darkest < luma)
		scale = qMin(scale, target * 256 / (luma - darkest));
	// Near-white colored samples contain paper as well as ink. Gradually
	// carry the chosen paper's hue into those samples.
	auto const tint = [&](int inkChannel, int paperChannel) {
		int const mapped = target + (inkChannel - luma) * scale / 256;
		return std::clamp(mapped + (paperChannel - paper) * darkest / 255, 0, 255);
	};
	return qRgba(tint(r, qRed(palette.paper)), tint(g, qGreen(palette.paper)),
		tint(b, qBlue(palette.paper)), qAlpha(color));
}

inline QRgb darkPdfPlotColor(QRgb color, PdfDarkPalette const & palette)
{
	if (!isChromaticPdfPixel(color))
		return darkPdfColor(color, palette);
	int const lightestInk = 144;
	int const paper = 240;
	int const light = std::min({qRed(color), qGreen(color), qBlue(color)});
	if (light <= lightestInk)
		return color;
	// Flattened plots have white baked into the antialiasing of colored
	// strokes. Fade those near-white samples without recoloring the ink.
	QRgb const tinted = darkPdfColor(color, palette);
	int const keep = qMax(0, paper - light);
	int const range = paper - lightestInk;
	auto const blend = [&](int source, int dark) {
		return (source * keep + dark * (range - keep) + range / 2) / range;
	};
	return qRgba(blend(qRed(color), qRed(tinted)), blend(qGreen(color), qGreen(tinted)),
		blend(qBlue(color), qBlue(tinted)), qAlpha(color));
}

// Look for a separate thin color scale, vertical or horizontal. A smooth
// photo alone isn't evidence: most colored samples outside the scale must
// come from its palette. Work only on the cached page probe, never on tiles.
inline bool pdfHasMatchingColorScale(QImage const & probe, QRect const & rect)
{
	auto const bin = [](QRgb c) {
		return (qRed(c) >> 4) * 256 + (qGreen(c) >> 4) * 16 + (qBlue(c) >> 4);
	};
	// Quantize to four bits per channel to tolerate resampling differences.
	// Build the histogram once even when there are many candidate strips.
	std::array<int, 4096> histogram{};
	QVector<int> columns(rect.width()), rows(rect.height());
	int total = 0;
	for (int y = 0; y < rect.height(); ++y) {
		auto const * row = reinterpret_cast<QRgb const *>(probe.constScanLine(rect.top() + y));
		for (int x = 0; x < rect.width(); ++x) {
			QRgb const c = row[rect.left() + x];
			if (isChromaticPdfPixel(c)) {
				++histogram[bin(c)];
				++columns[x];
				++rows[y];
				++total;
			}
		}
	}
	for (bool vertical : {true, false}) {
		auto const & counts = vertical ? columns : rows;
		int const across = vertical ? rect.width() : rect.height();
		int const length = vertical ? rect.height() : rect.width();
		auto const sample = [&](int i, int j) {
			auto const * row = reinterpret_cast<QRgb const *>(
				probe.constScanLine(rect.top() + (vertical ? j : i)));
			return row[rect.left() + (vertical ? i : j)];
		};
		int i = 0;
		while (i < across) {
			while (i < across && counts[i] * 2 < length)
				++i;
			int const first = i;
			while (i < across && counts[i] * 2 >= length)
				++i;
			int const area = (i - first) * length;
			if (i == first || (i - first) * 8 > length || total < 3 * area)
				continue;

			std::array<bool, 4096> palette{};
			int bins = 0;
			int jumps = 0;
			int matched = 0;
			int const center = (first + i - 1) / 2;
			QRgb prev = sample(center, 0);
			for (int j = 0; j < length; ++j) {
				QRgb const c = sample(center, j);
				if (isChromaticPdfPixel(c) && !palette[bin(c)]) {
					palette[bin(c)] = true;
					matched += histogram[bin(c)];
					++bins;
				}
				jumps += std::max({qAbs(qRed(c) - qRed(prev)), qAbs(qGreen(c) - qGreen(prev)),
					qAbs(qBlue(c) - qBlue(prev))}) > 32;
				prev = c;
			}
			// Discount the entire bar so its own pixels cannot prove a match.
			if (bins >= 8 && jumps <= qMax(2, length / 12)
			    && (matched - area) * 3 >= (total - area) * 2)
				return true;
		}
	}
	return false;
}

inline QImage pdfGraphicProtection(QImage const & probe, bool singleGraphic = false)
{
	int const width = probe.width();
	int const height = probe.height();
	QVector<bool> visited(width * height);
	QVector<int> region;
	QImage protection;
	QRect const page = probe.rect();
	auto const mark = [&](QRect rect, PdfDarkTint mode) {
		if (protection.isNull()) {
			protection = QImage(probe.size(), QImage::Format_Grayscale8);
			if (protection.isNull())
				return;
			protection.fill(0);
		}
		rect &= page;
		for (int y = rect.top(); y <= rect.bottom(); ++y)
			std::fill_n(protection.scanLine(y) + rect.left(), rect.width(), uchar(mode));
	};
	auto const pixelAt = [&](int x, int y) {
		return reinterpret_cast<QRgb const *>(probe.constScanLine(y))[x];
	};
	for (int start = 0; start < visited.size(); ++start) {
		if (visited[start] || qAlpha(pixelAt(start % width, start / width)) < 240)
			continue;
		region.clear();
		region.push_back(start);
		visited[start] = true;
		QRect extent;
		QRect chromatic;
		QRect neutralInk;
		int whitePixels = 0;
		int chromaticPixels = 0;
		int flatPastelPixels = 0;
		for (int i = 0; i < region.size(); ++i) {
			int const index = region[i];
			int const x = index % width;
			int const y = index / width;
			QRgb const pixel = pixelAt(x, y);
			QRect const pixelRect(x, y, 1, 1);
			extent |= pixelRect;
			if (isChromaticPdfPixel(pixel)) {
				chromatic |= pixelRect;
				++chromaticPixels;
				if (x && y && qGray(pixel) >= 184
				    && pixelAt(x - 1, y) == pixel && pixelAt(x, y - 1) == pixel)
					++flatPastelPixels;
			} else if (std::min({qRed(pixel), qGreen(pixel), qBlue(pixel)}) >= 248) {
				++whitePixels;
			} else if (std::max({qRed(pixel), qGreen(pixel), qBlue(pixel)}) < 150) {
				neutralInk |= pixelRect;
			}
			std::array<QPoint, 4> const neighbors = {
				QPoint(x - 1, y), QPoint(x + 1, y), QPoint(x, y - 1), QPoint(x, y + 1)
			};
			for (QPoint next : neighbors) {
				if (!page.contains(next))
					continue;
				int const neighbor = next.y() * width + next.x();
				if (visited[neighbor] || qAlpha(pixelAt(next.x(), next.y())) < 240)
					continue;
				visited[neighbor] = true;
				region.push_back(neighbor);
			}
		}
		qsizetype const pixels = region.size();
		if (pixels < 80 || pixels * 4 < extent.width() * extent.height() * 3)
			continue;
		// A white-backed bitmap can contain both large shaded regions and
		// fine, antialiased callouts. Classify the whole opaque rectangle,
		// including its white margins, before the coarse photo mask is merged.
		// Check plots with a matching scale before flat illustrations:
		// a gently graded field can appear flat at some probe resolutions.
		bool const canvas = extent.width() >= 12 && extent.height() >= 12
			&& pixels * 100 >= extent.width() * extent.height() * 98
			&& chromaticPixels * 10 >= pixels;
		if (canvas && whitePixels * 20 >= pixels && pdfHasMatchingColorScale(probe, extent)) {
			mark(extent.adjusted(-1, -1, 1, 1), PdfDarkTint::Heatmap);
			continue;
		}
		if (canvas && whitePixels * 5 >= pixels && whitePixels * 20 < pixels * 17) {
			bool const diagram = flatPastelPixels * 2 >= chromaticPixels;
			if (diagram || extent != page) {
				mark(extent.adjusted(-1, -1, 1, 1),
					diagram ? PdfDarkTint::DiagramInk : PdfDarkTint::Keep);
				continue;
			}
		}
		if (chromaticPixels * 5 >= pixels * 4 && chromatic.width() >= 3 && chromatic.height() >= 3) {
			// Smooth color fields can have no detectable sampling differences.
			// Keep the map and interior linework, and tint neutral ticks around it.
			mark(chromatic.adjusted(-1, -1, 1, 1), PdfDarkTint::ColorFringe);
			mark(chromatic.adjusted(1, 1, -1, -1), PdfDarkTint::Keep);
		} else if ((extent != page || singleGraphic) && extent.width() >= 8 && extent.height() >= 8
		    && whitePixels * 20 >= pixels * 17 && neutralInk.width() * 2 >= extent.width()
		    && neutralInk.height() * 2 >= extent.height()) {
			// Printed plots often store white paper together with their axes and
			// labels. Adapt the whole canvas so the coarse photo mask leaves no islands.
			mark(extent.adjusted(-1, -1, 1, 1), PdfDarkTint::PlotInk);
		}
	}
	return protection;
}

inline bool isPdfRasterFringe(QImage const & mask, int x, int y)
{
	auto const * row = mask.constScanLine(y);
	return !mask.constScanLine(qMax(0, y - 1))[x] || !mask.constScanLine(qMin(mask.height() - 1, y + 1))[x]
		|| (x > 0 && !row[x - 1]) || (x + 1 < mask.width() && !row[x + 1]);
}

// Both probes are the same PDF rendered at the same size. PDFium's image
// sampling flags affect image draws, so a difference is evidence of raster
// content. Nearby opaque pixels extend the protection over flat image areas.
// PDFium doesn't expose an image mask through Qt; indistinguishable samples
// and overlapping painted content cannot be classified exactly.
inline QImage pdfRasterProtection(QImage const & aliased, QImage const & halftone,
		bool protectScientificFigures = false)
{
	if (aliased.isNull() || aliased.size() != halftone.size()
	    || aliased.format() != QImage::Format_ARGB32
	    || halftone.format() != QImage::Format_ARGB32)
		return QImage();

	QImage graphics = protectScientificFigures ? pdfGraphicProtection(aliased) : QImage();
	constexpr int cell = pdfRasterProbeCell;
	int const columns = (aliased.width() + cell - 1) / cell;
	int const rows = (aliased.height() + cell - 1) / cell;
	enum { signal = 1, solid = 2, visited = 4 };
	QVector<quint8> cells(columns * rows);
	bool hasSignal = false;
	for (int row = 0; row < rows; ++row) {
		int const yEnd = qMin((row + 1) * cell, aliased.height());
		for (int column = 0; column < columns; ++column) {
			int const xEnd = qMin((column + 1) * cell, aliased.width());
			int differences = 0;
			int opaqueInk = 0;
			for (int y = row * cell; y < yEnd; ++y) {
				auto const * a = reinterpret_cast<QRgb const *>(aliased.constScanLine(y));
				auto const * b = reinterpret_cast<QRgb const *>(halftone.constScanLine(y));
				for (int x = column * cell; x < xEnd; ++x) {
					QRgb const p = a[x];
					QRgb const q = b[x];
					opaqueInk += qAlpha(p) >= 240 && !isPdfWhite(p);
					if (p == q || qMax(qAlpha(p), qAlpha(q)) < 24)
						continue;
					differences += std::max({qAbs(qRed(p) - qRed(q)),
						qAbs(qGreen(p) - qGreen(q)), qAbs(qBlue(p) - qBlue(q)),
						qAbs(qAlpha(p) - qAlpha(q))}) >= 6;
				}
			}
			int const area = (yEnd - row * cell) * (xEnd - column * cell);
			quint8 & state = cells[row * columns + column];
			if (differences >= 2) {
				state |= signal;
				hasSignal = true;
			}
			if (opaqueInk * 3 >= area * 2)
				state |= solid;
		}
	}
	if (!hasSignal)
		return graphics;

	QImage mask(columns, rows, QImage::Format_Grayscale8);
	if (mask.isNull())
		return graphics;
	mask.fill(0);
	QVector<int> connected;
	for (int start = 0; start < cells.size(); ++start) {
		if (!(cells[start] & signal) || (cells[start] & visited))
			continue;
		connected.clear();
		connected.push_back(start);
		cells[start] |= visited;
		QRect extent;
		QRect evidence;
		for (int i = 0; i < connected.size(); ++i) {
			int const index = connected[i];
			QPoint const point(index % columns, index / columns);
			QRect const tile(point, QSize(1, 1));
			extent |= tile;
			if (cells[index] & signal)
				evidence |= tile;
			std::array<int, 4> const neighbors = {
				point.x() > 0 ? index - 1 : -1,
				point.x() + 1 < columns ? index + 1 : -1,
				point.y() > 0 ? index - columns : -1,
				point.y() + 1 < rows ? index + columns : -1
			};
			for (int next : neighbors) {
				if (next < 0 || !cells[next] || (cells[next] & visited))
					continue;
				cells[next] |= visited;
				connected.push_back(next);
			}
		}
		// Avoid extending from a small image into a much larger adjacent fill.
		QRect const limit = evidence.adjusted(-2, -2, 2, 2);
		QRect const bounds = extent.intersected(limit);
		if (connected.size() * 4 >= extent.width() * extent.height() * 3) {
			// Fill holes such as light skies or white areas in screenshots.
			for (int y = bounds.top(); y <= bounds.bottom(); ++y)
				std::fill_n(mask.scanLine(y) + bounds.left(), bounds.width(), 255);
		} else {
			for (int index : connected) {
				QPoint const point(index % columns, index / columns);
				if (bounds.contains(point))
					mask.scanLine(point.y())[point.x()] = 255;
			}
		}
	}
	if (graphics.isNull())
		return mask;
	for (int y = 0; y < graphics.height(); ++y) {
		auto * row = graphics.scanLine(y);
		auto const * coarse = mask.constScanLine(y / cell);
		for (int x = 0; x < graphics.width(); ++x) {
			if (!row[x] && coarse[x / cell]) {
				row[x] = uchar(isPdfRasterFringe(mask, x / cell, y / cell)
					? PdfDarkTint::WhiteFringe : PdfDarkTint::Keep);
			}
		}
	}
	return graphics;
}

inline void tintPdfSpan(QRgb * first, QRgb * last, PdfDarkPalette const & palette)
{
	for (QRgb * pixel = first; pixel != last; ++pixel) {
		if (qAlpha(*pixel) > 0)
			*pixel = darkPdfColor(*pixel, palette);
	}
}

inline void tintPdfInkOnly(QImage & image, PdfDarkPalette const & palette)
{
	// Most ink-only pages are transparent outside text and fine strokes.
	// Skip transparent groups while leaving the source RGB bytes intact.
	for (int y = 0; y < image.height(); ++y) {
		auto * pixel = reinterpret_cast<QRgb *>(image.scanLine(y));
		QRgb * const end = pixel + image.width();
		while (end - pixel >= 4) {
			if (qAlpha(pixel[0] | pixel[1] | pixel[2] | pixel[3]) > 0)
				tintPdfSpan(pixel, pixel + 4, palette);
			pixel += 4;
		}
		tintPdfSpan(pixel, end, palette);
	}
}

inline void applyDarkPdfColors(QImage & image, QImage const & protection,
		QSize const & probeSize, QSize pagePixels = {}, QPoint origin = {}, QRgb paper = pdfDarkPaper)
{
	if (image.format() != QImage::Format_ARGB32)
		image = image.convertToFormat(QImage::Format_ARGB32);
	PdfDarkPalette const palette(paper);
	if (protection.isNull()) {
		tintPdfInkOnly(image, palette);
		return;
	}

	struct Span {
		int right;
		PdfDarkTint mode;
	};
	QVector<Span> spans;
	spans.reserve(protection.width());
	int const cell = protection.size() == probeSize ? 1 : pdfRasterProbeCell;
	if (pagePixels.isEmpty())
		pagePixels = image.size();
	auto const tileBoundary = [](int probe, int probeLength, int pageLength, int offset, int length) {
		qint64 const pageBoundary = (qint64(probe) * pageLength + probeLength - 1) / probeLength;
		return int(std::clamp<qint64>(pageBoundary - offset, 0, length));
	};
	int top = 0;
	for (int maskRow = 0; maskRow < protection.height(); ++maskRow) {
		int const probeBottom = qMin((maskRow + 1) * cell, probeSize.height());
		int const bottom = tileBoundary(probeBottom, probeSize.height(), pagePixels.height(),
			origin.y(), image.height());
		if (top == bottom)
			continue;
		auto const * mask = protection.constScanLine(maskRow);
		spans.clear();
		for (int column = 0; column < protection.width(); ++column) {
			int const probeRight = qMin((column + 1) * cell, probeSize.width());
			int const right = tileBoundary(probeRight, probeSize.width(), pagePixels.width(),
				origin.x(), image.width());
			if (right == 0)
				continue;
			PdfDarkTint mode = PdfDarkTint(mask[column]);
			if (cell != 1 && mode == PdfDarkTint::Keep && isPdfRasterFringe(protection, column, maskRow)) {
				// At probe-cell boundaries the mask can include white paper.
				// Trim that fringe without changing whites farther inside the image.
				mode = PdfDarkTint::WhiteFringe;
			}
			if (!spans.isEmpty() && spans.back().mode == mode)
				spans.back().right = right;
			else
				spans.push_back({right, mode});
			if (right == image.width())
				break;
		}
		for (int y = top; y < bottom; ++y) {
			auto * row = reinterpret_cast<QRgb *>(image.scanLine(y));
			int left = 0;
			for (Span const & span : std::as_const(spans)) {
				if (span.mode == PdfDarkTint::Ink) {
					tintPdfSpan(row + left, row + span.right, palette);
				} else if (span.mode == PdfDarkTint::DiagramInk || span.mode == PdfDarkTint::Heatmap) {
					for (int x = left; x < span.right; ++x) {
						if (qAlpha(row[x]) > 0)
							row[x] = darkPdfColor(row[x], palette, span.mode);
					}
				} else if (span.mode == PdfDarkTint::WhiteFringe) {
					for (int x = left; x < span.right; ++x) {
						if (qAlpha(row[x]) > 0 && isPdfWhite(row[x]))
							row[x] = (row[x] & 0xff000000) | palette.neutral[255];
					}
				} else if (span.mode == PdfDarkTint::PlotInk) {
					for (int x = left; x < span.right; ++x) {
						if (qAlpha(row[x]) > 0)
							row[x] = darkPdfPlotColor(row[x], palette);
					}
				} else if (span.mode == PdfDarkTint::ColorFringe) {
					for (int x = left; x < span.right; ++x) {
						if (qAlpha(row[x]) > 0 && !isChromaticPdfPixel(row[x]))
							row[x] = darkPdfColor(row[x], palette);
					}
				}
				left = span.right;
			}
		}
		top = bottom;
		if (top == image.height())
			break;
	}
}

// A standalone bitmap has no PDF image drawing operations to probe. Classify
// it as a single white-backed canvas, keeping unrecognized images (including
// photographs) intact. Apply the tint to the original alpha, not the probe.
inline QImage darkGraphicRaster(QImage const & source, QRgb paper)
{
	QImage probe = source.scaled(480, 480, Qt::KeepAspectRatio).convertToFormat(QImage::Format_ARGB32);
	if (probe.isNull())
		return source;
	if (source.hasAlphaChannel()) {
		for (int y = 0; y < probe.height(); ++y) {
			auto * row = reinterpret_cast<QRgb *>(probe.scanLine(y));
			for (int x = 0; x < probe.width(); ++x) {
				QRgb const c = row[x];
				auto const overWhite = [c](int v) { return 255 - (255 - v) * qAlpha(c) / 255; };
				row[x] = qRgb(overWhite(qRed(c)), overWhite(qGreen(c)), overWhite(qBlue(c)));
			}
		}
	}
	QImage const mask = pdfGraphicProtection(probe, true);
	if (mask.isNull())
		return source;
	PdfDarkTint const mode = PdfDarkTint(mask.constScanLine(0)[0]);
	if (mode != PdfDarkTint::Heatmap && mode != PdfDarkTint::DiagramInk && mode != PdfDarkTint::PlotInk)
		return source;
	QImage result = source;
	applyDarkPdfColors(result, mask, probe.size(), {}, {}, paper);
	return result;
}

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

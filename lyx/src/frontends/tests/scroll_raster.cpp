// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/ScrollRaster.h"

using lyx::frontend::ScrollRaster;

// Encode the document scanline in every pixel. A gap, a resampled blit
// or cumulative rounding drift then fails even while scrolling.
static QRgb pixel(int y, int zoom)
{
	return qRgb(y & 255, (unsigned(y) >> 8) & 255, zoom);
}

int main()
{
	ScrollRaster cache;
	for (double ratio : {0.9, 1., 1.125, 1.25, 1.35, 1.5, 1.65, 1.75, 1.875, 2.}) {
		for (int zoom : {100, 135, 202, 247, 135}) {
			QSize const logical(113, 103);
			QImage target(qCeil(logical.width() * ratio), qCeil(logical.height() * ratio),
				QImage::Format_RGB32);
			target.setDevicePixelRatio(ratio);
			int total = 0;
			for (int frame = 0; frame < 80; ++frame) {
				int const shift = frame % 3 == 0 ? 1 : frame % 3 == 1 ? 7 : 11;
				int const delta = frame < 42 ? shift : -shift;
				// The first render establishes a new raster phase at this zoom.
				if (frame)
					total += delta;
				cache.move(delta + 2);
				cache.move(-2);
				int drawn = 0;
				target.fill(Qt::magenta);
				QPainter painter(&target);
				if (!cache.paint(painter, logical, ratio, zoom, 4,
				    [&](QImage & strip, double offset, int, int) {
					drawn += strip.height();
					int const start = qRound((total - offset) * ratio);
					for (int i = 0; i < strip.height(); ++i)
						std::fill_n(reinterpret_cast<QRgb *>(strip.scanLine(i)),
							strip.width(), pixel(start + i, zoom));
				    }))
					return 1;
				painter.end();
				if (!frame ? drawn != target.height() : drawn > qCeil(15 * ratio) + 2)
					return 2;
				if (qAbs(cache.offset() * ratio) > 0.500001)
					return 3;
				int const start = qRound((total - cache.offset()) * ratio);
				for (int y = 0; y < target.height(); ++y) {
					QRgb const expected = pixel(start + y, zoom);
					if (target.pixel(0, y) != expected || target.pixel(target.width()-1, y) != expected)
						return 4;
				}
			}
		}
	}
	cache.reset();
	return cache.active() || cache.pending() ? 5 : 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

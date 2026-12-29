// -*- C++ -*-
// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LYX_SCROLL_RASTER_H
#define LYX_SCROLL_RASTER_H

#include <QImage>
#include <QPainter>
#include <QtMath>

namespace lyx { namespace frontend {

// Retain one viewport during fractional-DPI scrolling. Scanlines form a
// circular buffer: sliding it only changes the starting row. The exposed
// strip and the caret use the same displacement as the retained text.
class ScrollRaster {
public:
	void reset()
	{
		pixels_ = {};
		pending_ = 0;
	}

	bool active() const { return !pixels_.isNull(); }
	bool pending() const { return pending_ != 0; }
	void move(int shift) { pending_ += shift; }
	double offset() const { return phase_ / ratio_; }

	template<class Draw>
	bool paint(QPainter & output, QSize logical, double ratio, int zoom, int overlap, Draw draw)
	{
		QSize const size(qCeil(logical.width() * ratio), qCeil(logical.height() * ratio));
		// Unusually large surfaces fall back to normal widget painting.
		if (!output.isActive() || size.isEmpty()
		    || qint64(size.width()) * size.height() > 16 * 1024 * 1024) {
			reset();
			return false;
		}
		int const dpiX = output.device()->logicalDpiX();
		int const dpiY = output.device()->logicalDpiY();
		bool const rebuild = !active() || size != pixels_.size() || logical != logical_
			|| ratio != ratio_ || zoom != zoom_ || dpiX != dpiX_ || dpiY != dpiY_;
		int const h = size.height();
		int const w = size.width();
		int delta = 0;
		if (rebuild) {
			pixels_ = QImage(size, QImage::Format_RGB32);
			if (pixels_.isNull()) {
				reset();
				return false;
			}
			logical_ = logical;
			ratio_ = ratio;
			zoom_ = zoom;
			dpiX_ = dpiX;
			dpiY_ = dpiY;
		} else {
			// Round the cumulative displacement, never the wheel packets.
			double const exact = phase_ + pending_ * ratio;
			delta = qRound(exact);
			phase_ = exact - delta;
		}
		pending_ = 0;
		int const count = qMin(h, qAbs(delta) + qCeil(overlap * ratio) + 1);
		if (rebuild || count == h) {
			first_ = 0;
			phase_ = 0;
		} else {
			first_ = (first_ + delta + h) % h;
		}

		// Use writable views so even painters that replace their own clip
		// cannot touch preserved scanlines. Each view lives for one draw.
		int y = rebuild || delta <= 0 ? 0 : h - count;
		int const end = rebuild ? h : y + count;
		while (y < end) {
			int const row = (first_ + y) % h;
			int const rows = qMin(h - row, end - y);
			QImage strip(pixels_.scanLine(row), w, rows, pixels_.bytesPerLine(), pixels_.format());
			strip.setDevicePixelRatio(ratio);
			strip.setDotsPerMeterX(qRound(dpiX / 0.0254));
			strip.setDotsPerMeterY(qRound(dpiY / 0.0254));
			draw(strip, (phase_ - y) / ratio, qFloor((y - phase_) / ratio),
				qCeil((y + rows - phase_) / ratio));
			y += rows;
		}

		// Copy native pixels one-to-one without scaling the rounded-up edge.
		auto const present = [&](int from, int dest, int rows) {
			output.drawImage(QRectF(0, dest / ratio, w / ratio, rows / ratio),
				pixels_, QRectF(0, from, w, rows));
		};
		present(first_, 0, h - first_);
		if (first_)
			present(0, h - first_, first_);
		return true;
	}

private:
	QImage pixels_;
	QSize logical_;
	double ratio_ = 1, phase_ = 0;
	int pending_ = 0, first_ = 0, zoom_ = 0, dpiX_ = 0, dpiY_ = 0;
};

} } // namespace lyx::frontend

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

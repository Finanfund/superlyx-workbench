// -*- C++ -*-
// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LYX_WHEEL_SCROLL_H
#define LYX_WHEEL_SCROLL_H

#include <QWheelEvent>

#include <algorithm>
#include <cmath>

namespace lyx { namespace frontend {

// A fast Parsec wheel can bundle several notches into one Windows event.
// Zoom uses strict packet matching. During a scroll burst the sender may
// also add individually rounded ticks, or carry a rounding remainder.
inline int mouseWheelUnits(int axis, bool batched)
{
	if (axis % 120 == 0)
		return axis;
	constexpr double minTick = 512.0 / 3.0;
	constexpr double maxTick = 170.7;
	double const magnitude = std::abs(double(axis));
	int const ticks = int(std::round(magnitude / minTick));
	if (!ticks)
		return axis;
	double const lower = batched ? std::floor(minTick) * ticks : std::round(minTick * ticks);
	double const upper = batched ? std::ceil(maxTick) * ticks : std::round(maxTick * ticks);
	if (magnitude >= lower && magnitude <= upper)
		return (axis < 0 ? -120 : 120) * ticks;
	return axis;
}

inline QPoint wheelAngleDelta(QWheelEvent const & event)
{
	QPoint angle = event.angleDelta();
#ifdef Q_OS_WIN
	if (event.pixelDelta().isNull() && event.phase() == Qt::NoScrollPhase
	    && (angle.x() == 0 || angle.y() == 0)) {
		int & axis = angle.x() ? angle.rx() : angle.ry();
		axis = mouseWheelUnits(axis, false);
	}
#endif
	return angle;
}

// Keep the editor and PDF canvas on the same input policy. A large
// angle-only packet in a mouse burst is not evidence of a touchpad.
// Switching modes there would discard all unfinished wheel movement.
class WheelScrollSequence {
public:
	bool precision() const { return precision_; }

	int accept(int angle, bool pixels, Qt::ScrollPhase phase, qint64 now)
	{
		bool const continuing = now - lastInput_ < gapMs;
		lastInput_ = now;
		if (pixels || phase != Qt::NoScrollPhase || (continuing && precision_)) {
			precision_ = true;
			return angle;
		}
#ifdef Q_OS_WIN
		angle = mouseWheelUnits(angle, true);
		if (continuing && std::abs(double(angle)) >= 120)
			return angle;
#endif
		precision_ = angle % 120 != 0;
		return angle;
	}

private:
	static constexpr qint64 gapMs = 120;
	qint64 lastInput_ = -gapMs;
	bool precision_ = false;
};

// Work in logical pixels. Display scale affects whether the renderer can
// reuse a strip of pixels, never how far a wheel packet moves the document.
inline int wheelFrameStep(double pending, double elapsed_ms, bool precision,
                          int extent = 0)
{
	if (std::abs(pending) <= 0.5)
		return 0;
	// Windows delivers a batch of touchpad input about every 8-16 ms,
	// sometimes after a much longer stall. Present the distance across
	// intervening frames instead of consuming a whole batch on arrival.
	// The driver already supplies the fling; never synthesize a second one.
	double const blend = -std::expm1(-elapsed_ms / (precision ? 8.0 : 55.0));
	double distance = pending * blend;
	if (precision && extent > 0) {
		// Do not turn one late frame into a jump across a page.
		double const limit = std::max(1., extent * std::min(0.135, 0.010 * elapsed_ms));
		distance = std::clamp(distance, -limit, limit);
	}
	int const step = int(std::round(distance));
	return step ? step : (pending > 0.0 ? 1 : -1);
}

// Retain fractions on slow gestures. Bound the amount of stale input that
// can accumulate behind the finger, and cancel the tail on reversal.
inline double addScrollInput(double pending, double delta, bool precision, int extent)
{
	if (pending * delta < 0 && std::abs(pending) > 0.5)
		pending = 0;
	pending += delta;
	if (!precision || extent <= 0)
		return pending;
	double const limit = std::max(24., 0.18 * extent);
	return std::clamp(pending, -limit, limit);
}

} } // namespace lyx::frontend

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

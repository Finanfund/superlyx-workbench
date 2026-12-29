// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/WheelScroll.h"

#include <initializer_list>

using lyx::frontend::wheelFrameStep;
using lyx::frontend::addScrollInput;
using lyx::frontend::wheelAngleDelta;
using lyx::frontend::WheelScrollSequence;

int main()
{
#if QT_VERSION >= QT_VERSION_CHECK(5, 12, 0)
	auto const angle = [](QPoint raw, QPoint pixels = {}, Qt::ScrollPhase phase = Qt::NoScrollPhase) {
		QWheelEvent const event({}, {}, pixels, raw, Qt::NoButton, Qt::NoModifier, phase, false);
		return wheelAngleDelta(event);
	};
	for (int sign : {-1, 1}) {
		for (int value : {0, 1, 15, 60, 119, 120, 170, 172, 240, 340, 342, 360,
		                  511, 513, 682, 684, 720, 1876, 1879, 7680}) {
			QPoint const native(0, sign * value);
			if (angle(native) != native)
				return 12;
		}
		struct Packet { int value; int ticks; };
		Packet const packets[] = {{171, 1}, {341, 2}, {512, 3}, {683, 4},
		                          {853, 5}, {1024, 6}, {1877, 11}, {1878, 11}};
		for (auto const & packet : packets) {
			QPoint const raw(0, sign * packet.value);
#ifdef Q_OS_WIN
			QPoint const expected(0, sign * packet.ticks * 120);
#else
			QPoint const expected = raw;
#endif
			if (angle(raw) != expected || angle(raw.transposed()) != expected.transposed())
				return 13;
			if (angle(raw, {0, sign}) != raw || angle(raw, {}, Qt::ScrollUpdate) != raw
			    || angle({1, raw.y()}) != QPoint(1, raw.y()))
				return 14;
		}
#ifdef Q_OS_WIN
		// Rounding a coalesced event and coalescing individually rounded
		// events must both preserve every notch and the animation tail.
		for (double frame : {1000. / 75., 1000. / 144., 1000. / 240.}) {
			WheelScrollSequence sequence;
			double pending = 0, control = 0;
			qint64 now = 0;
			for (int ticks : {1, 2, 3, 5, 11, 4, 2, 1, -1, -7, -3}) {
				for (int tick : {170, 171}) {
					int const value = sequence.accept(sign * ticks * tick, false,
						Qt::NoScrollPhase, now += 13);
					if (sequence.precision() || value != sign * ticks * 120)
						return 16;
					pending = addScrollInput(pending, value / 120. * 135., sequence.precision(), 650);
					control = addScrollInput(control, sign * ticks * 135., false, 650);
					pending -= wheelFrameStep(pending, frame, sequence.precision(), 650);
					control -= wheelFrameStep(control, frame, false, 650);
					if (pending != control || pending * value <= 0)
						return 17;
				}
			}
		}
		WheelScrollSequence burst;
		burst.accept(sign * 171, false, Qt::NoScrollPhase, 0);
		// Unknown large deltas retain their actual distance. They must not
		// erase motion or make the next mouse notch a precision packet.
		if (burst.accept(sign * 689, false, Qt::NoScrollPhase, 15) != sign * 689
		    || burst.precision())
			return 18;
		if (burst.accept(sign * 341, false, Qt::NoScrollPhase, 28) != sign * 240
		    || burst.precision())
			return 19;
		// Explicit gesture data wins immediately. Fine angle input stays
		// precise across larger packets until a fresh sequence begins.
		if (burst.accept(sign * 171, true, Qt::NoScrollPhase, 35) != sign * 171
		    || !burst.precision())
			return 20;
		burst.accept(sign * 15, false, Qt::NoScrollPhase, 200);
		if (!burst.precision()
		    || burst.accept(sign * 171, false, Qt::NoScrollPhase, 218) != sign * 171
		    || !burst.precision())
			return 21;
		if (burst.accept(sign * 171, false, Qt::NoScrollPhase, 350) != sign * 120
		    || burst.precision())
			return 22;
		if (burst.accept(sign * 341, false, Qt::ScrollUpdate, 355) != sign * 341
		    || !burst.precision())
			return 23;
		// Mixed single and batched notches must leave exactly the same
		// unfinished motion as a Windows mouse when the wheel is released.
		for (double frame : {1000. / 75., 1000. / 144., 1000. / 240.}) {
			double pending = 0, native = 0;
			for (auto const & packet : packets) {
				int const units = angle({0, sign * packet.value}).y();
				bool const precise = units % 120 != 0;
				pending = addScrollInput(pending, units / 120. * 135., precise, 650);
				native = addScrollInput(native, sign * packet.ticks * 135., false, 650);
				pending -= wheelFrameStep(pending, frame, precise, 650);
				native -= wheelFrameStep(native, frame, false, 650);
				if (pending != native || sign * pending <= 0)
					return 15;
			}
		}
#endif
	}
#endif

	// One notch in either direction should stop gently at the same point
	// across refresh rates, without doubling its last step or oscillating.
	for (double const ms : {4., 7., 8., 16., 33.}) {
		for (int const direction : {-1, 1}) {
			double remaining = direction * 167.;
			int previous = 168;
			for (int i = 0; i < 168 && remaining; ++i) {
				int const step = wheelFrameStep(remaining, ms, false);
				if (direction * step < 1 || std::abs(step) > previous)
					return 1;
				previous = std::abs(step);
				remaining -= step;
			}
			if (remaining || previous != 1)
				return 2;
		}
	}

	// A high-resolution gesture carries fractions across packets. A half
	// pixel by itself must not generate a second frame in reverse.
	double remaining = 0;
	int distance = 0;
	for (int i = 0; i < 100; ++i) {
		remaining += 1.5;
		int const step = wheelFrameStep(remaining, 8., true);
		distance += step;
		remaining -= step;
	}
	for (int i = 0; i < 10 && std::abs(remaining) > .5; ++i) {
		int const step = wheelFrameStep(remaining, 8., true, 825);
		distance += step;
		remaining -= step;
	}
	if (wheelFrameStep(.5, 8., true) || wheelFrameStep(-.5, 8., true))
		return 3;
	if (distance != 150 || remaining)
		return 4;
	if (wheelFrameStep(83, 1000., false) != 83)
		return 5;

	// Delayed Windows packets may exceed the viewport height. Keep a
	// bounded tail, settle it promptly, and reverse on the very next frame.
	for (double ms : {4., 8., 16., 33.}) {
		double pending = addScrollInput(0., 832., true, 825);
		if (pending > 149 || addScrollInput(pending, -7., true, 825) != -7.)
			return 9;
		int frames = 0;
		while (std::abs(pending) > .5 && ++frames < 30) {
			int const step = wheelFrameStep(pending, ms, true, 825);
			if (step <= 0 || step > 112)
				return 10;
			pending -= step;
		}
		if (frames < 2 || std::abs(pending) > .5)
			return 11;
	}
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

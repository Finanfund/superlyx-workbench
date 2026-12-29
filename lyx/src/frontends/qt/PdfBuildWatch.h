// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.
#ifndef LYX_PDF_BUILD_WATCH_H
#define LYX_PDF_BUILD_WATCH_H

#include <QElapsedTimer>
#include <QString>

namespace lyx { namespace frontend {

// The native POST normally completes only after TeX exits. A lost reply
// must not override newer status polls, or time out a genuine long build.
class PdfBuildWatch {
public:
	enum Result { Waiting, Completed, Unacknowledged, Unreachable };

	static bool busy(QString const & state)
	{
		return state == "queued" || state == "exporting" || state == "compiling";
	}

	void start()
	{
		observedWork_ = false;
		idlePolls_ = 0;
		lastContact_ = 0;
		timer_.start();
	}

	Result observe(QString const & state, bool newOutcome, qint64 elapsed)
	{
		if (state.isEmpty()) {
			idlePolls_ = 0;
			return elapsed - lastContact_ >= 20000 ? Unreachable : Waiting;
		}
		lastContact_ = elapsed;
		if (busy(state)) {
			observedWork_ = true;
			idlePolls_ = 0;
			return Waiting;
		}
		if (observedWork_ || newOutcome)
			return Completed;
		// A healthy but unchanged ready/idle result can predate admission.
		// Require multiple fresh polls plus a grace period before retrying.
		return ++idlePolls_ >= 2 && elapsed >= 8000 ? Unacknowledged : Waiting;
	}

	qint64 elapsed() const { return timer_.elapsed(); }

private:
	QElapsedTimer timer_;
	qint64 lastContact_ = 0;
	int idlePolls_ = 0;
	bool observedWork_ = false;
};

} } // namespace lyx::frontend

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

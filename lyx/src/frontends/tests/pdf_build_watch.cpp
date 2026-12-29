// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/PdfBuildWatch.h"

using Watch = lyx::frontend::PdfBuildWatch;

int main()
{
	Watch watch;
	// An old successful PDF is not evidence of a new build starting.
	watch.start();
	if (watch.observe("ready", false, 1500) != Watch::Waiting
	    || watch.observe("idle", false, 7999) != Watch::Waiting
	    || watch.observe("ready", false, 8000) != Watch::Unacknowledged)
		return 1;
	// One late response after a pause cannot trigger a resubmission.
	watch.start();
	if (watch.observe("ready", false, 30000) != Watch::Waiting
	    || watch.observe("ready", true, 31500) != Watch::Completed)
		return 2;
	// The POST can remain open throughout a long TeX run and a missed poll.
	watch.start();
	if (watch.observe("queued", false, 9000) != Watch::Waiting
	    || watch.observe("exporting", false, 60000) != Watch::Waiting
	    || watch.observe("compiling", false, 600000) != Watch::Waiting
	    || watch.observe({}, false, 606000) != Watch::Waiting
	    || watch.observe("ready", false, 607500) != Watch::Completed)
		return 3;
	// A failed outcome that arrived between polls also settles the POST.
	watch.start();
	if (watch.observe("failed", true, 1200) != Watch::Completed)
		return 4;
	watch.start();
	if (watch.observe({}, false, 6000) != Watch::Waiting
	    || watch.observe({}, false, 20000) != Watch::Unreachable)
		return 5;
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LYX_FRONTEND_GUILIVEEDITINGREVIEW_H
#define LYX_FRONTEND_GUILIVEEDITINGREVIEW_H

#include <memory>

class QByteArray;
class QJsonArray;
class QString;
class QWidget;

namespace lyx {
class Buffer;
namespace liveEditingHighlights { struct ReviewMarks; }
}

namespace lyx::frontend {

class GuiView;

/// Show native before/after work areas for the current document.
void showLiveEditingReview(GuiView & view);

/// Map the review's Codex insertions onto the current editor buffer.
liveEditingHighlights::ReviewMarks liveRevisionInsertionMarks(Buffer const & current,
	QByteArray const & before, QByteArray const & after, QString const & afterHash,
	QJsonArray const & changes);

struct OverleafSyncInsertions;

/// Calculate the sync's native insertions once, then carry them to live positions.
std::shared_ptr<OverleafSyncInsertions const> overleafSyncInsertions(Buffer const & current,
	QByteArray const & before, QByteArray const & after);
liveEditingHighlights::ReviewMarks overleafSyncInsertionMarks(Buffer const & current,
	OverleafSyncInsertions const & sync);

/// Edit the shared colors used by live editing and revision review.
void showLiveEditingColors(QWidget * parent);

} // namespace lyx::frontend

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

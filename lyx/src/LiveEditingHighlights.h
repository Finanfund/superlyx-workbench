/**
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#ifndef LIVEEDITINGHIGHLIGHTS_H
#define LIVEEDITINGHIGHLIGHTS_H

#include "ColorCode.h"
#include "support/types.h"

#include <map>
#include <optional>
#include <vector>

class QByteArray;
class QColor;
class QString;

namespace lyx {

class Buffer;
class BufferView;
class Paragraph;

namespace frontend { class Painter; }

namespace liveEditingHighlights {

enum class Mark { Codex, Removed, User, Overleaf };

bool enabled();
void setEnabled(bool);
QColor color(Mark);
QColor defaultColor(Mark);
void setColor(Mark, QColor const &);

/// Highlight native insertion ranges from the committed revision journal.
void setLiveRevision(Buffer &, QString const & revisionId);
void clearLiveRevision(Buffer const &);
void refreshLiveRevision(Buffer const &);

/// Capture the native document before applying a sync, without mutating it.
QByteArray overleafSyncSnapshot(Buffer const &);
/// Highlight additions and replacements from the successfully adopted sync.
void setOverleafSyncRevision(Buffer &, QByteArray before, QByteArray after);
void clearOverleafSyncRevision(Buffer const &);

/// Half-open range in native paragraph character positions.
struct TextRange {
	pos_type begin;
	pos_type end;
	Mark mark;

	bool operator==(TextRange const & other) const
	{
		return begin == other.begin && end == other.end && mark == other.mark;
	}
};

/// Review marks belong to one private native work area, keyed by paragraph ID.
struct ReviewMarks {
	std::map<int, Mark> boundaries;
	std::map<int, std::vector<TextRange>> text;
};

bool setReviewMarks(BufferView const &, ReviewMarks);

void attachView(BufferView const &);
void detachView(BufferView const &);

struct Background {
	std::optional<Mark> boundary;
	std::vector<TextRange> const * textRanges = nullptr;
	std::vector<TextRange> const * overleafRanges = nullptr;
	bool changed = false;
};

Background paragraphBackground(BufferView const &, Paragraph const &);
void paintBackground(frontend::Painter &, int x, int y, int width, int height,
                     Mark);

} // namespace liveEditingHighlights
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

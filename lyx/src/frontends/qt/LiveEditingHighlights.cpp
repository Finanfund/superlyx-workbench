/**
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#include <config.h>

#include "LiveEditingHighlights.h"

#include "Buffer.h"
#include "BufferView.h"
#include "Color.h"
#include "ParIterator.h"
#include "Paragraph.h"

#include "ColorCache.h"
#include "GuiApplication.h"
#include "GuiLiveEditingReview.h"
#include "GuiPainter.h"
#include "LiveEditingDocument.h"
#include "LiveEditingHistory.h"

#include "support/qstring_helpers.h"

#include <QCoreApplication>
#include <QJsonArray>
#include <QSettings>
#include <QTimer>

#include <algorithm>
#include <array>
#include <memory>
#include <set>
#include <string>
#include <utility>

namespace lyx {
namespace liveEditingHighlights {
namespace {

constexpr auto enabledKey = "workbench/liveEditing/highlightEnabled";
constexpr std::array<char const *, 4> colorKeys = {
	"workbench/liveEditing/highlightColor",
	"workbench/liveEditing/removedColor",
	"workbench/liveEditing/userColor",
	"workbench/liveEditing/overleafColor"
};

size_t colorIndex(Mark mark)
{
	return static_cast<size_t>(mark);
}

struct Preferences {
	Preferences()
	{
		QSettings settings;
		enabled = settings.value(enabledKey, false).toBool();
		for (Mark const mark : {Mark::Codex, Mark::Removed, Mark::User, Mark::Overleaf}) {
			size_t const index = colorIndex(mark);
			QColor const stored(settings.value(colorKeys[index]).toString());
			colors[index] = stored.isValid() ? stored : defaultColor(mark);
		}
	}

	bool enabled;
	std::array<QColor, colorKeys.size()> colors;
};

Preferences & preferences()
{
	static Preferences state;
	return state;
}

struct Candidate {
	QString nativeHash;
	std::vector<TextRange> ranges;
	int checkedGeneration;
	bool matchesCurrent = true;
	std::optional<Mark> boundary = std::nullopt;
};

struct Revision {
	std::string fileName;
	QString id;
	std::map<int, Candidate> candidates;
	quint64 request = 0;
};

struct OverleafRevision {
	std::string fileName;
	QByteArray before;
	QByteArray after;
	std::shared_ptr<frontend::OverleafSyncInsertions const> insertions;
	std::map<int, Candidate> candidates;
	std::optional<int> mappedGeneration;
	quint64 request = 0;
};

struct ViewMarks {
	ReviewMarks review;
	std::set<int> reviewUpdates;
	std::set<int> livePainted;
};

std::map<Buffer const *, Revision> & revisions()
{
	static std::map<Buffer const *, Revision> state;
	return state;
}

std::map<Buffer const *, OverleafRevision> & overleafRevisions()
{
	static std::map<Buffer const *, OverleafRevision> state;
	return state;
}

std::map<BufferView const *, ViewMarks> & views()
{
	static std::map<BufferView const *, ViewMarks> state;
	return state;
}

bool hasView(Buffer const & buffer)
{
	return std::any_of(views().begin(), views().end(), [&buffer](auto const & item) {
		return &item.first->buffer() == &buffer;
	});
}

Candidate const * currentCandidate(Buffer const & buffer, Paragraph const & paragraph,
	std::map<int, Candidate> & candidates)
{
	auto const match = candidates.find(paragraph.id());
	if (match == candidates.end())
		return nullptr;
	Candidate & candidate = match->second;
	if (candidate.checkedGeneration != buffer.id()) {
		candidate.matchesCurrent = frontend::live::nativeParagraphHash(buffer, paragraph)
			== candidate.nativeHash;
		candidate.checkedGeneration = buffer.id();
	}
	return candidate.matchesCurrent ? &candidate : nullptr;
}


std::vector<TextRange> const * liveRanges(Buffer const & buffer, Paragraph const & paragraph)
{
	auto const revision = revisions().find(&buffer);
	if (revision == revisions().end() || buffer.absFileName() != revision->second.fileName)
		return nullptr;
	auto const * candidate = currentCandidate(buffer, paragraph, revision->second.candidates);
	return candidate ? &candidate->ranges : nullptr;
}


void redrawReviewViews(Mark mark)
{
	std::set<Buffer const *> buffers;
	for (auto & [view, state] : views()) {
		if (!view->buffer().isReviewSnapshot())
			continue;
		for (auto const & [id, boundary] : state.review.boundaries)
			if (boundary == mark)
				state.reviewUpdates.insert(id);
		for (auto const & [id, ranges] : state.review.text)
			if (std::any_of(ranges.begin(), ranges.end(), [mark](TextRange const & range) {
				    return range.mark == mark;
			    }))
				state.reviewUpdates.insert(id);
		buffers.insert(&view->buffer());
	}
	for (Buffer const * buffer : buffers)
		buffer->changed(false);
}

void repaintLiveViews(Buffer const & buffer)
{
	for (auto & [view, state] : views())
		if (&view->buffer() == &buffer)
			state.reviewUpdates.insert(state.livePainted.begin(), state.livePainted.end());
	buffer.changed(false);
}


void requestLiveRanges(Buffer const & buffer, Revision & revision)
{
	if (revision.request || !enabled() || buffer.absFileName() != revision.fileName)
		return;
	static quint64 nextRequest = 0;
	revision.request = ++nextRequest;
	// Parse journal snapshots after the live-edit transaction and outside painting.
	QTimer::singleShot(0, QCoreApplication::instance(), [key = &buffer, request = revision.request] {
		auto found = revisions().find(key);
		if (found == revisions().end() || found->second.request != request
		    || key->absFileName() != found->second.fileName)
			return;
		Revision & revision = found->second;
		using frontend::live_history::LiveEditingHistory;
		QString const file = toqstr(revision.fileName);
		QString const id = revision.id;
		QByteArray before, after;
		if (!LiveEditingHistory::loadBefore(file, id, &before, nullptr)
		    || !LiveEditingHistory::loadAfter(file, id, &after, nullptr))
			return;
		QJsonObject const entry = LiveEditingHistory::get(file, id).value("entry").toObject();
		auto marks = frontend::liveRevisionInsertionMarks(*key, before, after,
			entry.value("afterSourceHash").toString(), entry.value("changes").toArray());
		for (auto it = key->par_iterator_begin(); it != key->par_iterator_end(); ++it) {
			auto range = marks.text.find(it->id());
			if (range != marks.text.end())
				revision.candidates.emplace(it->id(), Candidate{
					frontend::live::nativeParagraphHash(*key, *it),
					std::move(range->second), key->id()});
		}
		repaintLiveViews(*key);
	});
}


void requestOverleafRanges(Buffer const & buffer, OverleafRevision & revision)
{
	if (!enabled() || revision.request || revision.mappedGeneration == buffer.id())
		return;
	static quint64 nextRequest = 0;
	revision.request = ++nextRequest;
	// Defer snapshot parsing and range projection outside painting. Coalesce
	// local keystrokes and keep painting only verified ranges while they settle.
	int const delay = revision.mappedGeneration ? 100 : 0;
	QTimer::singleShot(delay, QCoreApplication::instance(), [key = &buffer, request = revision.request] {
		auto found = overleafRevisions().find(key);
		if (found == overleafRevisions().end() || found->second.request != request)
			return;
		OverleafRevision & sync = found->second;
		sync.request = 0;
		if (!enabled())
			return;
		if (key->absFileName() != sync.fileName) {
			clearOverleafSyncRevision(*key);
			return;
		}
		if (!sync.insertions) {
			sync.insertions = frontend::overleafSyncInsertions(*key, sync.before, sync.after);
			sync.before.clear();
			sync.after.clear();
			if (!sync.insertions) {
				clearOverleafSyncRevision(*key);
				return;
			}
		}

		auto marks = frontend::overleafSyncInsertionMarks(*key, *sync.insertions);
		sync.candidates.clear();
		sync.mappedGeneration = key->id();
		for (auto it = key->par_iterator_begin(); it != key->par_iterator_end(); ++it) {
			auto range = marks.text.find(it->id());
			auto boundary = marks.boundaries.find(it->id());
			if (range == marks.text.end() && boundary == marks.boundaries.end())
				continue;
			Candidate candidate{frontend::live::nativeParagraphHash(*key, *it), {}, key->id()};
			if (range != marks.text.end())
				candidate.ranges = std::move(range->second);
			if (boundary != marks.boundaries.end())
				candidate.boundary = boundary->second;
			sync.candidates.emplace(it->id(), std::move(candidate));
		}
		repaintLiveViews(*key);
	});
}


void redrawLiveViews()
{
	for (auto & [buffer, revision] : revisions()) {
		requestLiveRanges(*buffer, revision);
		repaintLiveViews(*buffer);
	}
}

} // namespace


QColor defaultColor(Mark mark)
{
	switch (mark) {
	case Mark::Codex: return QColor(229, 244, 231);
	case Mark::Removed: return QColor(249, 228, 230);
	case Mark::User: return QColor(228, 237, 250);
	case Mark::Overleaf: return QColor(255, 239, 198);
	}
	return QColor();
}


bool enabled()
{
	return preferences().enabled;
}


void setEnabled(bool value)
{
	if (enabled() == value)
		return;
	preferences().enabled = value;
	QSettings().setValue(enabledKey, value);
	redrawLiveViews();
	// A synced document may have no Codex journal entry at all.
	for (auto & [buffer, sync] : overleafRevisions()) {
		requestOverleafRanges(*buffer, sync);
		if (!revisions().count(buffer))
			repaintLiveViews(*buffer);
	}
}


QColor color(Mark mark)
{
	return preferences().colors[colorIndex(mark)];
}


void setColor(Mark mark, QColor const & value)
{
	if (!value.isValid())
		return;
	QColor const rgb(value.red(), value.green(), value.blue());
	if (color(mark) == rgb)
		return;
	size_t const index = colorIndex(mark);
	preferences().colors[index] = rgb;
	QSettings().setValue(colorKeys[index], rgb.name());
	if (mark == Mark::Codex)
		redrawLiveViews();
	if (mark == Mark::Overleaf)
		for (auto const & [buffer, revision] : overleafRevisions())
			repaintLiveViews(*buffer);
	redrawReviewViews(mark);
}


void setLiveRevision(Buffer & buffer, QString const & revisionId)
{
	if (buffer.isUnnamed() || buffer.isInternal() || revisionId.isEmpty()) {
		clearLiveRevision(buffer);
		return;
	}
	// Hidden included buffers are destroyed without a BufferView teardown.
	// Restore their journal entry if the user later opens a view for them.
	if (!hasView(buffer))
		return;

	std::string const fileName = buffer.absFileName();
	auto const current = revisions().find(&buffer);
	if (current != revisions().end() && current->second.id == revisionId
	    && current->second.fileName == fileName)
		return;

	auto const installed = revisions().insert_or_assign(&buffer, Revision{fileName, revisionId, {}});
	requestLiveRanges(buffer, installed.first->second);
	repaintLiveViews(buffer);
}


void clearLiveRevision(Buffer const & buffer)
{
	if (revisions().erase(&buffer))
		repaintLiveViews(buffer);
}


void refreshLiveRevision(Buffer const & buffer)
{
	auto const revision = revisions().find(&buffer);
	if (revision == revisions().end())
		return;
	// Undo and redo can restore native paragraphs with different IDs.
	revision->second.candidates.clear();
	revision->second.request = 0;
	requestLiveRanges(buffer, revision->second);
}


QByteArray overleafSyncSnapshot(Buffer const & buffer)
{
	return frontend::live::nativeDocumentSnapshot(buffer);
}


void setOverleafSyncRevision(Buffer & buffer, QByteArray before, QByteArray after)
{
	if (buffer.isUnnamed() || buffer.isInternal() || !hasView(buffer))
		return;
	if (before.isEmpty() || after.isEmpty()) {
		clearOverleafSyncRevision(buffer);
		return;
	}
	OverleafRevision sync;
	sync.fileName = buffer.absFileName();
	sync.before = std::move(before);
	sync.after = std::move(after);
	auto const installed = overleafRevisions().insert_or_assign(&buffer, std::move(sync));
	requestOverleafRanges(buffer, installed.first->second);
	repaintLiveViews(buffer);
}


void clearOverleafSyncRevision(Buffer const & buffer)
{
	if (overleafRevisions().erase(&buffer))
		repaintLiveViews(buffer);
}


bool setReviewMarks(BufferView const & view, ReviewMarks marks)
{
	auto & state = views()[&view];
	if (state.review.boundaries == marks.boundaries && state.review.text == marks.text)
		return false;

	auto update = [&state](auto const & old, auto const & next) {
		for (auto const & [id, value] : old) {
			auto const replacement = next.find(id);
			if (replacement == next.end() || !(replacement->second == value))
				state.reviewUpdates.insert(id);
		}
		for (auto const & item : next)
			if (old.count(item.first) == 0)
				state.reviewUpdates.insert(item.first);
	};
	update(state.review.boundaries, marks.boundaries);
	update(state.review.text, marks.text);
	state.review = std::move(marks);
	view.buffer().changed(false);
	return true;
}


void attachView(BufferView const & view)
{
	// Initialize the process-wide settings away from the paint path.
	(void) preferences();
	views().try_emplace(&view);
}


void detachView(BufferView const & view)
{
	views().erase(&view);
	Buffer const & buffer = view.buffer();
	if (!hasView(buffer)) {
		revisions().erase(&buffer);
		overleafRevisions().erase(&buffer);
	}
}


Background paragraphBackground(BufferView const & view, Paragraph const & paragraph)
{
	auto const entries = views().find(&view);
	if (entries == views().end())
		return {};
	ViewMarks & state = entries->second;

	Background background;
	int const id = paragraph.id();
	background.changed = state.reviewUpdates.erase(id) != 0;
	if (view.buffer().isReviewSnapshot()) {
		auto const boundary = state.review.boundaries.find(id);
		if (boundary != state.review.boundaries.end())
			background.boundary = boundary->second;
		auto const text = state.review.text.find(id);
		if (text != state.review.text.end())
			background.textRanges = &text->second;
	} else if (!enabled()) {
		// Invalidate cached rows once, leaving both revisions available for re-enable.
		background.changed |= state.livePainted.erase(id) != 0;
	} else {
		Buffer const & buffer = view.buffer();
		background.textRanges = liveRanges(buffer, paragraph);
		auto const overleaf = overleafRevisions().find(&buffer);
		if (overleaf != overleafRevisions().end() && buffer.absFileName() == overleaf->second.fileName) {
			requestOverleafRanges(buffer, overleaf->second);
			if (auto const * candidate = currentCandidate(buffer, paragraph, overleaf->second.candidates)) {
				background.boundary = candidate->boundary;
				if (!candidate->ranges.empty())
					background.overleafRanges = &candidate->ranges;
			}
		}
		// Also redraw on a validity transition after local editing or undo.
		if (background.textRanges || background.overleafRanges || background.boundary)
			background.changed |= state.livePainted.insert(id).second;
		else
			background.changed |= state.livePainted.erase(id) != 0;
	}
	return background;
}


void paintBackground(frontend::Painter & painter, int x, int y, int width,
                     int height, Mark mark)
{
	auto * native = dynamic_cast<frontend::GuiPainter *>(&painter);
	if (!native || width <= 0 || height <= 0)
		return;

	QColor fill = color(mark);
	int const background = qGray(frontend::guiApp->colorCache().get(Color_background).rgb());
	if (background < 110 && fill.value() > background + 45) {
		// Preserve the chosen hue against the editor's dark document canvas.
		int const saturation = std::min(fill.hsvSaturation() * 4, 155);
		fill = QColor::fromHsv(fill.hsvHue(), saturation, background + 30);
	}
	native->fillRect(x, y, width, height, fill);
}


} // namespace liveEditingHighlights
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

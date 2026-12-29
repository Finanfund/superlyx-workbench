// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include <config.h>

#include "GuiLiveEditingReview.h"

#include "Buffer.h"
#include "BufferView.h"
#include "Cursor.h"
#include "DispatchResult.h"
#include "FuncRequest.h"
#include "FuncStatus.h"
#include "GuiKeySymbol.h"
#include "GuiView.h"
#include "GuiWorkArea.h"
#include "InsetList.h"
#include "KeyMap.h"
#include "KeySequence.h"
#include "LiveEditingDiff.h"
#include "LiveEditingDocument.h"
#include "LiveEditingHighlights.h"
#include "LiveEditingHistory.h"
#include "LiveEditingServer.h"
#include "LyXRC.h"
#include "PaintedIcon.h"
#include "ParIterator.h"
#include "ParagraphList.h"
#include "Text.h"
#include "TextMetrics.h"
#include "Undo.h"
#include "insets/Inset.h"
#include "qt_helpers.h"

#include <QApplication>
#include <QCheckBox>
#include <QClipboard>
#include <QColorDialog>
#include <QComboBox>
#include <QContextMenuEvent>
#include <QDateTime>
#include <QDialog>
#include <QDialogButtonBox>
#include <QDir>
#include <QFormLayout>
#include <QFrame>
#include <QHBoxLayout>
#include <QIcon>
#include <QInputMethod>
#include <QInputMethodEvent>
#include <QKeyEvent>
#include <QLabel>
#include <QMenu>
#include <QMessageBox>
#include <QMouseEvent>
#include <QPainter>
#include <QPointer>
#include <QPushButton>
#include <QScreen>
#include <QSet>
#include <QSettings>
#include <QShortcut>
#include <QSignalBlocker>
#include <QSplitter>
#include <QTimer>
#include <QUuid>
#include <QVBoxLayout>
#include <QWheelEvent>

#include <algorithm>
#include <array>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <sstream>
#include <utility>
#include <vector>

namespace lyx::frontend {
namespace {

using liveEditingHighlights::Mark;
using liveEditingHighlights::ReviewMarks;
using liveEditingHighlights::TextRange;
using live_history::LiveEditingHistory;

char const reviewGeometryKey[] = "revisionReview/geometry";


class ReviewDialogWindow : public QDialog
{
public:
	explicit ReviewDialogWindow(QWidget * parent) : QDialog(parent)
	{
		setWindowFlags(Qt::Dialog | Qt::WindowTitleHint | Qt::WindowSystemMenuHint
			| Qt::WindowMaximizeButtonHint | Qt::WindowCloseButtonHint);
		auto * fullscreen = new QShortcut(QKeySequence(Qt::Key_F11), this);
		fullscreen->setContext(Qt::WidgetWithChildrenShortcut);
		connect(fullscreen, &QShortcut::activated, this, [this] {
			if (isFullScreen()) {
				leaveFullScreen();
			} else {
				was_maximized_ = isMaximized();
				showFullScreen();
			}
		});
	}

protected:
	void keyPressEvent(QKeyEvent * event) override
	{
		if (event->key() == Qt::Key_Escape && leaveFullScreen())
			event->accept();
		else
			QDialog::keyPressEvent(event);
	}

	bool leaveFullScreen()
	{
		if (!isFullScreen())
			return false;
		if (was_maximized_)
			showMaximized();
		else
			showNormal();
		return true;
	}

private:
	bool was_maximized_ = false;
};


bool isNavigation(FuncCode action)
{
	switch (action) {
	case LFUN_CHAR_BACKWARD:
	case LFUN_CHAR_BACKWARD_SELECT:
	case LFUN_CHAR_FORWARD:
	case LFUN_CHAR_FORWARD_SELECT:
	case LFUN_CHAR_LEFT:
	case LFUN_CHAR_LEFT_SELECT:
	case LFUN_CHAR_RIGHT:
	case LFUN_CHAR_RIGHT_SELECT:
	case LFUN_WORD_BACKWARD:
	case LFUN_WORD_BACKWARD_SELECT:
	case LFUN_WORD_FORWARD:
	case LFUN_WORD_FORWARD_SELECT:
	case LFUN_WORD_LEFT:
	case LFUN_WORD_LEFT_SELECT:
	case LFUN_WORD_RIGHT:
	case LFUN_WORD_RIGHT_SELECT:
	case LFUN_UP:
	case LFUN_UP_SELECT:
	case LFUN_DOWN:
	case LFUN_DOWN_SELECT:
	case LFUN_LINE_BEGIN:
	case LFUN_LINE_BEGIN_SELECT:
	case LFUN_LINE_END:
	case LFUN_LINE_END_SELECT:
	case LFUN_PARAGRAPH_UP:
	case LFUN_PARAGRAPH_UP_SELECT:
	case LFUN_PARAGRAPH_DOWN:
	case LFUN_PARAGRAPH_DOWN_SELECT:
	case LFUN_SCREEN_UP:
	case LFUN_SCREEN_UP_SELECT:
	case LFUN_SCREEN_DOWN:
	case LFUN_SCREEN_DOWN_SELECT:
	case LFUN_CELL_FORWARD:
	case LFUN_CELL_BACKWARD:
	case LFUN_BUFFER_BEGIN:
	case LFUN_BUFFER_BEGIN_SELECT:
	case LFUN_BUFFER_END:
	case LFUN_BUFFER_END_SELECT:
	case LFUN_INSET_SELECT_ALL:
	case LFUN_COPY:
		return true;
	default:
		return false;
	}
}


bool isFontChange(FuncCode action)
{
	switch (action) {
	case LFUN_FONT_EMPH:
	case LFUN_FONT_BOLD:
	case LFUN_FONT_DEFAULT:
	case LFUN_FONT_ITAL:
	case LFUN_FONT_NOUN:
	case LFUN_FONT_ROMAN:
	case LFUN_FONT_SANS:
	case LFUN_FONT_STRIKEOUT:
	case LFUN_FONT_TYPEWRITER:
	case LFUN_FONT_UNDERLINE:
		return true;
	default:
		return false;
	}
}


bool singleLine(QString const & text)
{
	return !text.isEmpty() && std::none_of(text.cbegin(), text.cend(), [](QChar ch) {
		return ch.category() == QChar::Other_Control
			|| ch.category() == QChar::Separator_Line
			|| ch.category() == QChar::Separator_Paragraph;
	});
}


// Text before an inset can change its character offset. Its ordinal among
// the paragraph's insets stays fixed for the supported draft operations.
QByteArray draftParagraphPath(DocIterator position)
{
	while (!position.empty() && !position.inTexted())
		position.resize(position.depth() - 1);
	QByteArray path;
	for (size_t level = 0; level < position.depth(); ++level) {
		CursorSlice const & slice = position[level];
		path += QByteArray::number(slice.idx()) + ':' + QByteArray::number(slice.pit());
		if (level + 1 < position.depth()) {
			int ordinal = 0;
			for (pos_type pos = 0; pos < slice.pos(); ++pos)
				if (slice.paragraph().getInset(pos))
					++ordinal;
			path += ':' + QByteArray::number(ordinal) + '/';
		}
	}
	return path;
}


bool protectedMouseTarget(BufferView & view, Text const & text, QPoint const & position)
{
	Inset * const inset = view.textMetrics(&text).checkInsetHit(position.x(), position.y());
	if (!inset || inset->asInsetMath())
		return false;
	if (inset->descendable(view)) {
		for (size_t i = 0; i < inset->nargs(); ++i)
			if (Text const * cell = inset->getText(i))
				if (protectedMouseTarget(view, *cell, position))
					return true;
	}
	return !inset->asInsetText() && inset->clickable(view, position.x(), position.y());
}


class ReviewWorkArea : public GuiWorkArea
{
public:
	ReviewWorkArea(Buffer & buffer, GuiView & view, QSet<QByteArray> editable,
		std::function<void()> edited, std::function<void(QString const &)> status)
		: GuiWorkArea(buffer, view), editable_(std::move(editable)),
		  edited_(std::move(edited)), status_(std::move(status))
	{
		setDialogMode(true);
		setAcceptDrops(false);
		viewport()->setAcceptDrops(false);
		viewport()->installEventFilter(this);
		if (buffer.isReadonly())
			setAttribute(Qt::WA_InputMethodEnabled, false);
	}

protected:
	void keyPressEvent(QKeyEvent * event) override
	{
		if (event->key() == Qt::Key_Escape || event->key() == Qt::Key_F11) {
			event->ignore();
			return;
		}
		// The surrounding GuiView still owns the real document. Resolve its
		// shortcuts here and dispatch only commands scoped to this snapshot.
		event->accept();
		if (event->type() == QEvent::ShortcutOverride)
			return;
		if (event->key() == Qt::Key_Tab || event->key() == Qt::Key_Backtab) {
			focusNextPrevChild(event->key() == Qt::Key_Tab && !event->modifiers().testFlag(Qt::ShiftModifier));
			return;
		}
		KeySymbol key;
		setKeySymbol(&key, event);
		if (!key.isOK() || key.isModifier())
			return;
		KeyModifier const mods = q_key_state(event->modifiers());
		FuncRequest command = keys_.addkey(key, mods);
		if (command.action() == LFUN_COMMAND_PREFIX || command.action() == LFUN_NOACTION)
			return;
		if (command.action() == LFUN_UNKNOWN_ACTION && mods == ShiftModifier)
			command = keys_.addkey(key, NoModifier);

		if (command.action() == LFUN_PASTE || command.action() == LFUN_CLIPBOARD_PASTE_SIMPLE) {
			paste();
			return;
		}
		if (command.action() == LFUN_SELF_INSERT
		    || (command.action() == LFUN_UNKNOWN_ACTION && key.isText()
		        && !(mods & MetaModifier)
		        && bool(mods & ControlModifier) == bool(mods & AltModifier))) {
			if (singleLine(event->text()))
				execute(FuncRequest(LFUN_SELF_INSERT, qstring_to_ucs4(event->text())));
			return;
		}
		execute(command);
	}

	void inputMethodEvent(QInputMethodEvent * event) override
	{
		if (!ime_active_ && !canEdit(LFUN_SELF_INSERT)) {
			event->ignore();
			return;
		}
		if (!event->commitString().isEmpty()) {
			if (!singleLine(event->commitString()) || !canEdit(LFUN_SELF_INSERT)) {
				event->ignore();
				return;
			}
			KeySequence commit;
			for (QChar const ch : event->commitString()) {
				KeySymbol key;
				key.init(ch.unicode());
				commit.addkey(key, NoModifier);
			}
			FuncRequest const shortcut = theTopLevelKeymap().getBinding(commit);
			if (shortcut != FuncRequest::noaction && shortcut != FuncRequest::unknown
			    && shortcut.action() != LFUN_SELF_INSERT) {
				event->ignore();
				return;
			}
			// Keep the native composition display and its selection handling.
			// It dispatches the commit through the active work area.
			view().setCurrentWorkArea(this);
		}
		Q_EMIT preeditChanged(event);
		if (!event->commitString().isEmpty() && edited_)
			edited_();
		ime_active_ = !event->preeditString().isEmpty();
		event->accept();
	}

	bool eventFilter(QObject * watched, QEvent * event) override
	{
		if (watched == viewport()) {
			switch (event->type()) {
			case QEvent::Wheel: {
				auto const modifiers = static_cast<QWheelEvent *>(event)->modifiers();
				if ((modifiers == Qt::ControlModifier && lyxrc.scroll_wheel_zoom == LyXRC::SCROLL_WHEEL_ZOOM_CTRL)
				    || (modifiers == Qt::ShiftModifier && lyxrc.scroll_wheel_zoom == LyXRC::SCROLL_WHEEL_ZOOM_SHIFT))
					return true;
				break;
			}
			case QEvent::MouseButtonPress:
			case QEvent::MouseButtonRelease:
			case QEvent::MouseButtonDblClick: {
				auto const * mouse = static_cast<QMouseEvent *>(event);
				if (mouse->button() == Qt::MiddleButton
				    || (mouse->modifiers() & (Qt::ControlModifier | Qt::MetaModifier)))
					return true;
				BufferView & bv = bufferView();
				if (mouse->button() == Qt::LeftButton && mouse->pos().x() >= 0 && bv.ready()
				    && protectedMouseTarget(bv, bv.buffer().text(), mouse->pos())) {
					if (event->type() == QEvent::MouseButtonRelease && bv.mouseSelecting()) {
						// Finish a drag in the text margin without activating
						// the protected inset under the release point.
						QPointF const margin(-bv.horizScrollOffset() - 1, mouse->pos().y());
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
						QMouseEvent release(QEvent::MouseButtonRelease, margin, mouse->globalPosition(),
							mouse->button(), mouse->buttons(), mouse->modifiers(), mouse->pointingDevice());
#else
						QMouseEvent release(QEvent::MouseButtonRelease, margin, mouse->screenPos(),
							mouse->button(), mouse->buttons(), mouse->modifiers());
#endif
						QApplication::sendEvent(viewport(), &release);
					}
					return true;
				}
				break;
			}
			default:
				break;
			}
		}
		return GuiWorkArea::eventFilter(watched, event);
	}

	void contextMenuEvent(QContextMenuEvent * event) override
	{
		QMenu menu(this);
		auto add = [this, &menu](QString const & title, FuncCode action) {
			menu.addAction(title, this, [this, action] { execute(FuncRequest(action)); });
		};
		add(qt_("Copy"), LFUN_COPY);
		if (!bufferView().buffer().isReadonly()) {
			add(qt_("Cut"), LFUN_CUT);
			menu.addAction(qt_("Paste"), this, [this] { paste(); });
			menu.addSeparator();
			add(qt_("Undo"), LFUN_UNDO);
			add(qt_("Redo"), LFUN_REDO);
		}
		menu.exec(event->globalPos());
		event->accept();
	}

private:
	bool canEdit(FuncCode action) const
	{
		BufferView const & bv = bufferView();
		if (bv.buffer().isReadonly())
			return false;
		Cursor const & cursor = bv.cursor();
		if (!editable_.contains(draftParagraphPath(cursor)))
			return false;
		DocIterator const begin = cursor.selectionBegin();
		DocIterator const end = cursor.selectionEnd();
		if (&begin.inset() != &end.inset() || begin.idx() != end.idx()
		    || begin.pit() != end.pit() || begin.pos() > end.pos())
			return false;
		pos_type first = begin.pos();
		pos_type last = end.pos();
		if (!cursor.selection()) {
			if (action == LFUN_CHAR_DELETE_BACKWARD)
				--first;
			else if (action == LFUN_CHAR_DELETE_FORWARD)
				++last;
		}
		if (first < 0 || last > begin.lastpos())
			return false;
		if (begin.inMathed())
			return true;
		Paragraph const & paragraph = begin.paragraph();
		for (pos_type pos = first; pos < last; ++pos)
			if (paragraph.getInset(pos))
				return false;
		return true;
	}

	void paste()
	{
		QString const text = QApplication::clipboard()->text();
		if (singleLine(text))
			execute(FuncRequest(LFUN_SELF_INSERT, qstring_to_ucs4(text)));
		else if (!text.isEmpty() && status_)
			status_(qt_("Paste one line of text at a time."));
	}

	void execute(FuncRequest command)
	{
		FuncCode const action = command.action();
		bool const navigation = isNavigation(action);
		bool const undo = action == LFUN_UNDO || action == LFUN_REDO;
		bool const math = bufferView().cursor().inMathed()
			&& (action == LFUN_MATH_INSERT || action == LFUN_MATH_SPACE
			    || action == LFUN_MATH_DELIM || action == LFUN_MATH_BIGDELIM);
		bool const edit = action == LFUN_SELF_INSERT || action == LFUN_CUT
			|| action == LFUN_CHAR_DELETE_BACKWARD || action == LFUN_CHAR_DELETE_FORWARD
			|| isFontChange(action) || math;
		if (!navigation && !(undo && !bufferView().buffer().isReadonly()) && !(edit && canEdit(action))) {
			if (status_ && (edit || action == LFUN_PARAGRAPH_BREAK || action == LFUN_NEWLINE_INSERT))
				status_(qt_("Edit within a single paragraph or an existing equation."));
			return;
		}
		command.setOrigin(FuncRequest::KEYBOARD);
		BufferView & bv = bufferView();
		FuncStatus flag;
		if (!bv.getStatus(command, flag) || !flag.enabled())
			return;
		Cursor & cursor = bv.cursor();
		cursor.saveBeforeDispatchPosXY();
		UndoGroupHelper undo_group(&bv.buffer());
		DispatchResult result;
		bv.dispatch(command, result);
		if (!result.dispatched()) {
			cursor.dispatch(command);
			result = cursor.result();
		}
		if (result.needBufferUpdate() || bv.buffer().needUpdate()) {
			cursor.clearBufferUpdate();
			bv.buffer().updateBuffer();
		}
		bv.processUpdateFlags(result.screenUpdate() | Update::FitCursor);
		startBlinkingCaret();
		if (!navigation && edited_)
			edited_();
	}

	KeySequence keys_{&theTopLevelKeymap(), &theTopLevelKeymap()};
	QSet<QByteArray> editable_;
	std::function<void()> edited_;
	std::function<void(QString const &)> status_;
	bool ime_active_ = false;
};


QString errorMessage(QJsonObject const & response, QString const & fallback)
{
	QString const message = response.value("message").toString();
	return message.isEmpty() ? fallback : message;
}


std::unique_ptr<Buffer> snapshotBuffer(Buffer const & source, QByteArray const & data, bool read_only)
{
	// The synthetic path keeps relative graphics and local layouts resolvable
	// while preventing a disk watcher from tracking the real document.
	QString const filename = QStringLiteral(".lyx-review-")
		+ QUuid::createUuid().toString(QUuid::WithoutBraces) + QStringLiteral(".lyx");
	auto snapshot = std::make_unique<Buffer>(
		QDir(toqstr(source.filePath())).filePath(filename).toUtf8().toStdString(), false);
	snapshot->setInternal(true);
	snapshot->setReviewSnapshot(true);
	snapshot->setUnnamed(true);
	if (!snapshot->readString(data.toStdString()) || snapshot->paragraphs().empty())
		return {};
	snapshot->setFullyLoaded(true);
	snapshot->setReadonly(read_only);
	snapshot->updateBuffer();
	snapshot->markClean();
	return snapshot;
}


struct DraftParagraph
{
	QJsonObject record;
	Paragraph const * native;
};

using DraftParagraphs = std::map<QByteArray, DraftParagraph>;


DraftParagraphs draftParagraphs(Buffer & buffer)
{
	QJsonArray const records = live::paragraphRecords(buffer);
	DraftParagraphs result;
	auto record = records.begin();
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it, ++record)
		result.emplace(draftParagraphPath(it), DraftParagraph{record->toObject(), &*it});
	return result;
}


QString revisionLabel(QJsonObject const & entry)
{
	QString const title = entry.value("name").toString();
	QString raw_time = entry.value("finishedAt").toString();
	if (raw_time.isEmpty())
		raw_time = entry.value("createdAt").toString();
	QDateTime const timestamp = QDateTime::fromString(raw_time, Qt::ISODate);
	QString const time = timestamp.isValid()
		? timestamp.toLocalTime().toString(QStringLiteral("yyyy-MM-dd HH:mm:ss")) : raw_time;
	return qt_("%1 — %2").arg(title.isEmpty() ? qt_("Revision") : title, time);
}


bool showChange(ReviewWorkArea & area, StableDocIterator const & change)
{
	BufferView & bv = area.bufferView();
	DocIterator const position = change.asDocIterator(&bv.buffer());
	if (position.atEnd())
		return false;
	bv.setCursor(position);
	bv.showCursor(SCROLL_CENTER);
	return bv.caretInView();
}


void alignChanges(BufferView & before, BufferView & after)
{
	auto y = [](BufferView const & view) { return view.getPos(view.cursor()).y; };
	bool const before_is_higher = y(before) < y(after);
	BufferView & higher = before_is_higher ? before : after;
	BufferView & lower = before_is_higher ? after : before;
	// At the end of a document, centering can leave one side lower.
	// If the other pane hits its top limit, align to its new position.
	higher.scrollDocView(y(higher) - y(lower));
	lower.scrollDocView(y(lower) - y(higher));
}


using ScrollAnchor = std::array<pit_type, 2>;


std::vector<ScrollAnchor> scrollAnchors(Buffer const & before, Buffer const & after,
	bool source_edit)
{
	ScrollAnchor const sizes{pit_type(before.paragraphs().size()), pit_type(after.paragraphs().size())};
	if (!source_edit && sizes[0] == sizes[1])
		return {};

	std::array<std::vector<QString>, 2> hashes;
	std::array<Buffer const *, 2> const buffers{&before, &after};
	for (size_t side = 0; side < buffers.size(); ++side) {
		hashes[side].reserve(sizes[side]);
		for (Paragraph const & paragraph : buffers[side]->paragraphs())
			hashes[side].push_back(live::paragraphHash(*buffers[side], paragraph));
	}

	std::vector<ScrollAnchor> anchors{{-1, -1}};
	pit_type start = 0;
	while (start < std::min(sizes[0], sizes[1]) && hashes[0][start] == hashes[1][start]) {
		anchors.push_back({start, start});
		++start;
	}
	ScrollAnchor end = sizes;
	while (start < std::min(end[0], end[1]) && hashes[0][end[0] - 1] == hashes[1][end[1] - 1]) {
		--end[0];
		--end[1];
	}

	// Use unique unchanged paragraphs that retain their order across the edit.
	std::map<QString, ScrollAnchor> occurrences;
	for (size_t side = 0; side < buffers.size(); ++side)
		for (pit_type pit = start; pit < end[side]; ++pit) {
			auto & position = occurrences.try_emplace(hashes[side][pit], ScrollAnchor{-1, -1}).first->second[side];
			position = position == -1 ? pit : -2;
		}
	std::vector<ScrollAnchor> candidates;
	for (pit_type pit = start; pit < end[0]; ++pit) {
		ScrollAnchor const & match = occurrences.at(hashes[0][pit]);
		if (match[0] == pit && match[1] >= 0)
			candidates.push_back(match);
	}
	std::vector<pit_type> next_min(candidates.size() + 1, end[1]);
	for (size_t i = candidates.size(); i > 0; --i)
		next_min[i - 1] = std::min(next_min[i], candidates[i - 1][1]);
	pit_type previous_max = start - 1;
	for (size_t i = 0; i < candidates.size(); ++i) {
		if (previous_max < candidates[i][1] && candidates[i][1] < next_min[i + 1])
			anchors.push_back(candidates[i]);
		previous_max = std::max(previous_max, candidates[i][1]);
	}
	while (end[0] < sizes[0]) {
		anchors.push_back(end);
		++end[0];
		++end[1];
	}
	anchors.push_back(sizes);
	return anchors;
}


std::vector<ScrollAnchor> scrollAnchors(Buffer const & before, Buffer const & after,
	QJsonArray const & changes)
{
	bool const source_edit = std::any_of(changes.begin(), changes.end(), [](QJsonValue const & value) {
		return value.toObject().value("type") == QStringLiteral("source");
	});
	return scrollAnchors(before, after, source_edit);
}


struct NativePosition {
	Paragraph const * paragraph = nullptr;
	pos_type pos = 0;

	bool boundary() const { return pos == paragraph->size(); }

	StableDocIterator location(Buffer const & buffer) const
	{
		if (!paragraph)
			return {};
		DocIterator position = buffer.getParFromID(paragraph->id());
		if (!position.atEnd())
			position.pos() = pos;
		return position;
	}
};

using ChangeLocation = std::array<NativePosition, 2>;


// A paragraph break carries layout data separately from the visible text.
// Matching inset shells allow the same comparison to descend into text cells.
class NativeText
{
public:
	NativeText(ParagraphList const & paragraphs, pit_type begin, pit_type end)
	{
		for (pit_type pit = begin; pit < end; ++pit) {
			Paragraph const & paragraph = paragraphs[pit];
			layouts_.emplace(&paragraph, live::reviewParagraphLayoutState(paragraph));
			for (auto const & element : paragraph.insetList())
				insets_.emplace(element.inset, live::reviewInsetShell(*element.inset));
			for (pos_type pos = 0; pos <= paragraph.size(); ++pos)
				positions.push_back({&paragraph, pos});
		}
		// A one-sided change can fall between paragraphs or at the end of the
		// document on the side with no changed tokens.
		if (end < pit_type(paragraphs.size()))
			end_position_ = {&paragraphs[end], 0};
		else if (!paragraphs.empty())
			end_position_ = {&paragraphs.back(), paragraphs.back().size()};
	}

	NativePosition positionAt(size_t index) const
	{
		return index < positions.size() ? positions[index] : end_position_;
	}

	bool same(size_t index, NativeText const & other, size_t other_index) const
	{
		NativePosition const & lhs = positions[index];
		NativePosition const & rhs = other.positions[other_index];
		Paragraph const & before = *lhs.paragraph;
		Paragraph const & after = *rhs.paragraph;
		if (lhs.boundary() || rhs.boundary())
			return lhs.boundary() && rhs.boundary()
				&& layouts_.at(&before) == other.layouts_.at(&after)
				&& before.parEndChange() == after.parEndChange();
		if (before.getChar(lhs.pos) != after.getChar(rhs.pos)
		    || before.lookupChange(lhs.pos) != after.lookupChange(rhs.pos)
		    || before.getFontSettings(before.inInset().buffer().params(), lhs.pos)
			!= after.getFontSettings(after.inInset().buffer().params(), rhs.pos))
			return false;
		Inset const * const old_inset = before.getInset(lhs.pos);
		Inset const * const new_inset = after.getInset(rhs.pos);
		if (!old_inset || !new_inset)
			return old_inset == new_inset;
		return old_inset->lyxCode() == new_inset->lyxCode()
			&& old_inset->nargs() == new_inset->nargs()
			&& insets_.at(old_inset) == other.insets_.at(new_inset);
	}

	std::vector<NativePosition> positions;

private:
	NativePosition end_position_;
	std::map<Paragraph const *, std::string> layouts_;
	std::map<Inset const *, std::string> insets_;
};


struct HighlightedChanges {
	ReviewMarks marks;

	void add(NativePosition const & position, Mark mark)
	{
		int const id = position.paragraph->id();
		if (position.boundary()) {
			marks.boundaries.insert_or_assign(id, mark);
		} else {
			auto & ranges = marks.text[id];
			if (!ranges.empty() && ranges.back().end == position.pos && ranges.back().mark == mark)
				++ranges.back().end;
			else
				ranges.push_back({position.pos, position.pos + 1, mark});
		}
	}
};


std::optional<Mark> existingMark(ReviewMarks const & marks, NativePosition const & position)
{
	int const id = position.paragraph->id();
	if (position.boundary()) {
		auto const found = marks.boundaries.find(id);
		if (found != marks.boundaries.end())
			return found->second;
	} else {
		auto const found = marks.text.find(id);
		if (found != marks.text.end()) {
			auto const & ranges = found->second;
			auto const range = std::lower_bound(ranges.begin(), ranges.end(), position.pos,
				[](TextRange const & span, pos_type pos) { return span.end <= pos; });
			if (range != ranges.end() && range->begin <= position.pos)
				return range->mark;
		}
	}
	return {};
}


// Both source edits and older paragraph revisions retain their native
// snapshots. Use their characters and insets even when history has only line
// locations or a truncated snippet.
class ReviewDifference {
public:
	ReviewDifference(HighlightedChanges * before, HighlightedChanges * after,
		ReviewMarks const * carry = nullptr, Mark insertion = Mark::Codex)
		: before_(before), after_(after), carry_(carry), insertion_(insertion)
	{}

	void compare(ParagraphList const & lhs, ParagraphList const & rhs,
		std::vector<ScrollAnchor> const & anchors = {})
	{
		if (anchors.empty() && lhs.size() == rhs.size()) {
			for (pit_type pit = 0; pit < pit_type(lhs.size()); ++pit)
				compare(NativeText(lhs, pit, pit + 1), NativeText(rhs, pit, pit + 1));
			return;
		}
		ScrollAnchor begin{0, 0};
		for (ScrollAnchor const & anchor : anchors) {
			if (anchor[0] < 0 || anchor[0] == pit_type(lhs.size()))
				continue;
			compare(NativeText(lhs, begin[0], anchor[0]),
				NativeText(rhs, begin[1], anchor[1]));
			begin = {anchor[0] + 1, anchor[1] + 1};
			compare(NativeText(lhs, anchor[0], begin[0]),
				NativeText(rhs, anchor[1], begin[1]));
		}
		compare(NativeText(lhs, begin[0], lhs.size()),
			NativeText(rhs, begin[1], rhs.size()));
	}

	std::optional<ChangeLocation> const & firstChange() const { return first_change_; }

private:
	void compare(NativeText const & lhs, NativeText const & rhs)
	{
		auto const & left = lhs.positions;
		auto const & right = rhs.positions;
		auto const changes = liveEditingDiff::changedSpans(left.size(), right.size(),
			[&](size_t i, size_t j) { return lhs.same(i, rhs, j); });
		size_t i = 0;
		size_t j = 0;
		for (auto const & change : changes) {
			while (i < change.beforeBegin)
				matched(left[i++], right[j++]);
			if (!first_change_)
				first_change_ = ChangeLocation{lhs.positionAt(i), rhs.positionAt(j)};
			if (before_)
				for (; i < change.beforeEnd; ++i)
					before_->add(left[i], Mark::Removed);
			i = change.beforeEnd;
			// A bounded diff can leave a region with both insertions and
			// unchanged text. Only paint proven insertions from a sync.
			if (after_ && (insertion_ != Mark::Overleaf || (!carry_ && change.exact)))
				for (; j < change.afterEnd; ++j)
					after_->add(right[j], carry_ ? Mark::User : insertion_);
			j = change.afterEnd;
		}
		while (i < left.size())
			matched(left[i++], right[j++]);
	}

	void matched(NativePosition const & lhs, NativePosition const & rhs)
	{
		if (carry_)
			if (auto const mark = existingMark(*carry_, lhs))
				after_->add(rhs, *mark);
		if (lhs.boundary())
			return;
		Inset const * const before = lhs.paragraph->getInset(lhs.pos);
		if (!before)
			return;
		Inset const * const after = rhs.paragraph->getInset(rhs.pos);
		for (size_t cell = 0; cell < before->nargs(); ++cell) {
			Text const * const old_text = before->getText(cell);
			Text const * const new_text = after->getText(cell);
			if (old_text && new_text)
				compare(NativeText(old_text->paragraphs(), 0, old_text->paragraphs().size()),
					NativeText(new_text->paragraphs(), 0, new_text->paragraphs().size()));
		}
	}

	HighlightedChanges * before_;
	HighlightedChanges * after_;
	ReviewMarks const * carry_;
	Mark insertion_;
	std::optional<ChangeLocation> first_change_;
};


class RevisionReview : public ReviewDialogWindow
{
public:
	RevisionReview(GuiView & view, GuiWorkArea & source)
		: ReviewDialogWindow(&view), view_(view), source_(&source),
		  document_(toqstr(source.bufferView().buffer().absFileName()))
	{
		setWindowTitle(qt_("Document Revision Review"));
		setMinimumSize(620, 395);
		if (QScreen const * screen = this->screen())
			resize(std::min(1100, screen->availableGeometry().width() * 9 / 10),
			       std::min(720, screen->availableGeometry().height() * 9 / 10));

		auto * layout = new QVBoxLayout(this);
		auto * controls = new QHBoxLayout;
		layout->addLayout(controls);
		auto * revision_label = new QLabel(qt_("&Revision"), this);
		controls->addWidget(revision_label);
		revisions_ = new QComboBox(this);
		revisions_->setSizeAdjustPolicy(QComboBox::AdjustToMinimumContentsLengthWithIcon);
		revisions_->setMinimumContentsLength(34);
		revision_label->setBuddy(revisions_);
		controls->addWidget(revisions_, 1);
		scroll_lock_ = new QCheckBox(qt_("Sync Scrolling"), this);
		scroll_lock_->setChecked(true);
		controls->addWidget(scroll_lock_);
		auto * colors = new QPushButton(qt_("Colors..."), this);
		colors->setAutoDefault(false);
		controls->addWidget(colors);
		connect(colors, &QPushButton::clicked, this, [this] {
			showLiveEditingColors(this);
			for (ReviewWorkArea * pane : {left_.get(), right_.get()})
				if (pane)
					pane->bufferView().processUpdateFlags(Update::ForceDraw);
		});

		auto * splitter = new QSplitter(Qt::Horizontal, this);
		splitter->setChildrenCollapsible(false);
		left_layout_ = addPane(*splitter, qt_("Before"), qt_("Original document"));
		right_layout_ = addPane(*splitter, qt_("After"), qt_("Editable draft"));
		splitter->setStretchFactor(0, 1);
		splitter->setStretchFactor(1, 1);
		layout->addWidget(splitter, 1);
		status_ = new QLabel(this);
		status_->setTextFormat(Qt::PlainText);
		status_->setWordWrap(true);
		status_->setTextInteractionFlags(Qt::TextSelectableByMouse);
		status_->hide();
		layout->addWidget(status_);

		auto * buttons = new QDialogButtonBox(QDialogButtonBox::Close, this);
		restore_ = buttons->addButton(qt_("Restore Left Version"), QDialogButtonBox::ActionRole);
		apply_ = buttons->addButton(qt_("Apply Right Version"), QDialogButtonBox::ActionRole);
		for (QPushButton * button : {restore_, apply_}) {
			button->setEnabled(false);
			button->setAutoDefault(false);
		}
		layout->addWidget(buttons);
		connect(buttons, &QDialogButtonBox::rejected, this, &RevisionReview::reject);
		connect(restore_, &QPushButton::clicked, this, [this] { applyVersion(Version::Left); });
		connect(apply_, &QPushButton::clicked, this, [this] { applyVersion(Version::Right); });
		connect(revisions_, QOverload<int>::of(&QComboBox::currentIndexChanged),
			this, [this](int index) { selectRevision(index); });
		restoreGeometry(QSettings().value(reviewGeometryKey).toByteArray());

		highlight_timer_.setSingleShot(true);
		highlight_timer_.setInterval(100);
		connect(&highlight_timer_, &QTimer::timeout, this, [this] { updateDraftMarks(); });

		QJsonObject const history = LiveEditingHistory::list(document_);
		if (!history.value("ok").toBool()) {
			showStatus(errorMessage(history, qt_("Revision history could not be opened.")));
			revisions_->setEnabled(false);
			return;
		}
		QSignalBlocker const blocked(revisions_);
		for (QJsonValue const & value : history.value("entries").toArray()) {
			QJsonObject const entry = value.toObject();
			if (entry.value("state").toString() == QStringLiteral("complete"))
				revisions_->addItem(revisionLabel(entry), entry.value("id").toString());
		}
		if (revisions_->count() == 0) {
			showStatus(qt_("This document has no saved live-edit revisions."));
			revisions_->setEnabled(false);
			return;
		}
		selectRevision(0);
	}

	~RevisionReview() override
	{
		QSettings().setValue(reviewGeometryKey, saveGeometry());
		clearPanes();
	}

	void reject() override
	{
		if (mayDiscard())
			QDialog::reject();
	}

private:
	enum class Version { Left, Right };

	static QVBoxLayout * addPane(QSplitter & splitter, QString const & title, QString const & detail)
	{
		auto * pane = new QFrame(&splitter);
		pane->setFrameStyle(QFrame::StyledPanel | QFrame::Plain);
		auto * layout = new QVBoxLayout(pane);
		layout->setContentsMargins(0, 0, 0, 0);
		layout->setSpacing(0);
		auto * header = new QWidget(pane);
		header->setSizePolicy(QSizePolicy::Preferred, QSizePolicy::Fixed);
		header->setBackgroundRole(QPalette::AlternateBase);
		header->setAutoFillBackground(true);
		auto * heading = new QHBoxLayout(header);
		heading->setContentsMargins(10, 5, 10, 5);
		auto * label = new QLabel(title, header);
		QFont font = label->font();
		font.setBold(true);
		label->setFont(font);
		heading->addWidget(label);
		heading->addStretch();
		heading->addWidget(new QLabel(detail, header));
		layout->addWidget(header);
		splitter.addWidget(pane);
		return layout;
	}

	void showStatus(QString const & text)
	{
		status_->setText(text);
		status_->setVisible(!text.isEmpty());
	}

	void syncScroll(size_t side)
	{
		if (!scroll_lock_->isChecked() || !left_ || !right_)
			return;
		size_t const other = 1 - side;
		std::array<ReviewWorkArea *, 2> const panes{left_.get(), right_.get()};
		BufferView const & source = panes[side]->bufferView();
		BufferView & target = panes[other]->bufferView();
		if (!source.ready())
			return;
		TextMetrics const & metrics = source.textMetrics(&source.buffer().text());
		auto const top = std::find_if(metrics.begin(), metrics.end(), [](auto const & entry) {
			return entry.second.hasPosition() && entry.second.bottom() > 0;
		});
		if (top == metrics.end())
			return;

		pit_type pit = top->first;
		ParagraphMetrics const & paragraph = top->second;
		double fraction = double(std::max(0, -paragraph.top())) / std::max(1, paragraph.height());
		if (!scroll_anchors_.empty()) {
			auto const next = std::lower_bound(scroll_anchors_.begin(), scroll_anchors_.end(), pit,
				[side](ScrollAnchor const & anchor, pit_type position) { return anchor[side] < position; });
			if (next == scroll_anchors_.end() || pit >= scroll_anchors_.back()[side])
				return;
			if ((*next)[side] == pit) {
				pit = (*next)[other];
			} else {
				ScrollAnchor const & previous = *(next - 1);
				pit_type const target_begin = previous[other] + 1;
				pit_type const target_count = (*next)[other] - target_begin;
				if (target_count == 0) {
					// An insertion has no counterpart until the next common paragraph.
					pit = target_begin;
					fraction = 0.0;
				} else {
					pit_type const source_begin = previous[side] + 1;
					double const offset = (pit - source_begin + fraction) * target_count
						/ ((*next)[side] - source_begin);
					pit = target_begin + pit_type(offset);
					fraction = offset - pit_type(offset);
				}
			}
			pit_type const target_size = scroll_anchors_.back()[other];
			if (pit == target_size) {
				--pit;
				fraction = 1.0;
			}
		}
		target.scrollToParagraph(pit, fraction);
	}

	bool mayDiscard()
	{
		QApplication::inputMethod()->commit();
		if (!right_buffer_ || right_buffer_->isClean())
			return true;
		return QMessageBox::question(this, qt_("Discard Draft"),
			qt_("Discard your unapplied edits to this revision?"),
			QMessageBox::Discard | QMessageBox::Cancel, QMessageBox::Cancel) == QMessageBox::Discard;
	}

	void restoreSource()
	{
		GuiWorkArea * const active = view_.currentWorkArea();
		if (active && (active == left_.get() || active == right_.get()))
			view_.setCurrentWorkArea(source_ ? source_.data() : view_.currentMainWorkArea());
	}

	void clearPanes()
	{
		highlight_timer_.stop();
		restoreSource();
		left_.reset();
		right_.reset();
		left_buffer_.reset();
		after_buffer_.reset();
		right_buffer_.reset();
	}

	void restoreSelection()
	{
		QSignalBlocker const blocked(revisions_);
		revisions_->setCurrentIndex(selected_);
	}

	void selectRevision(int index)
	{
		if (index < 0 || index == selected_ || !source_)
			return;
		if (!mayDiscard()) {
			restoreSelection();
			return;
		}
		QString const id = revisions_->itemData(index).toString();
		QJsonObject const result = LiveEditingHistory::get(document_, id);
		QByteArray before_data;
		QByteArray after_data;
		QString error;
		if (!result.value("ok").toBool()
		    || !LiveEditingHistory::loadBefore(document_, id, &before_data, &error)
		    || !LiveEditingHistory::loadAfter(document_, id, &after_data, &error)) {
			showStatus(error.isEmpty() ? errorMessage(result, qt_("The selected revision could not be loaded.")) : error);
			restoreSelection();
			return;
		}
		Buffer const & source = source_->bufferView().buffer();
		auto before = snapshotBuffer(source, before_data, true);
		auto after = snapshotBuffer(source, after_data, true);
		auto draft = snapshotBuffer(source, after_data, false);
		if (!before || !after || !draft) {
			showStatus(qt_("LyX could not read the selected revision's document snapshots."));
			restoreSelection();
			return;
		}

		clearPanes();
		left_buffer_ = std::move(before);
		after_buffer_ = std::move(after);
		right_buffer_ = std::move(draft);
		left_data_ = std::move(before_data);
		right_data_ = std::move(after_data);
		entry_ = result.value("entry").toObject();
		selected_ = index;
		baseline_ = draftParagraphs(*after_buffer_);
		QSet<QByteArray> editable;
		for (auto const & [path, paragraph] : baseline_)
			if (paragraph.record.value("editable").toBool())
				editable.insert(path);

		right_.reset(new ReviewWorkArea(*right_buffer_, view_, std::move(editable),
			[this] { highlight_timer_.start(); }, [this](QString const & error) { showStatus(error); }));
		left_.reset(new ReviewWorkArea(*left_buffer_, view_, {}, {}, {}));
		left_->setAccessibleName(qt_("Document before the revision, read-only"));
		right_->setAccessibleName(qt_("Document after the revision, editable draft"));
		scroll_anchors_ = scrollAnchors(*left_buffer_, *after_buffer_, entry_.value("changes").toArray());
		connect(left_.get(), &GuiWorkArea::verticalScrollCompleted, this, [this] { syncScroll(0); });
		connect(right_.get(), &GuiWorkArea::verticalScrollCompleted, this, [this] { syncScroll(1); });
		left_layout_->insertWidget(1, left_.get(), 1);
		right_layout_->insertWidget(1, right_.get(), 1);
		QSignalBlocker const blocked(revisions_);
		revisions_->setCurrentIndex(index);
		restore_->setEnabled(!source.isReadonly());
		apply_->setEnabled(!source.isReadonly());
		showStatus({});

		HighlightedChanges removed;
		HighlightedChanges added;
		ReviewDifference revision(&removed, &added);
		revision.compare(left_buffer_->paragraphs(), after_buffer_->paragraphs(), scroll_anchors_);
		codex_ = std::move(added.marks);
		liveEditingHighlights::setReviewMarks(left_->bufferView(), std::move(removed.marks));
		updateDraftMarks(false);
		if (auto const & change = revision.firstChange()) {
			StableDocIterator const before_position = (*change)[0].location(*left_buffer_);
			StableDocIterator const after_position = (*change)[1].location(*after_buffer_);
			QTimer::singleShot(0, right_.get(), [this, before_position, after_position] {
				left_->resizeBufferView();
				right_->resizeBufferView();
				bool const left_positioned = showChange(*left_, before_position);
				bool const right_positioned = showChange(*right_, after_position);
				if (left_positioned && right_positioned)
					alignChanges(left_->bufferView(), right_->bufferView());
			});
		}
	}

	void updateDraftMarks(bool updateRemoved = true)
	{
		if (!right_buffer_)
			return;
		HighlightedChanges draft;
		ReviewDifference(nullptr, &draft, &codex_).compare(after_buffer_->paragraphs(),
			right_buffer_->paragraphs());
		if (liveEditingHighlights::setReviewMarks(right_->bufferView(), std::move(draft.marks)))
			right_->bufferView().processUpdateFlags(Update::ForceDraw);
		if (updateRemoved) {
			HighlightedChanges removed;
			ReviewDifference(&removed, nullptr).compare(left_buffer_->paragraphs(),
				right_buffer_->paragraphs(), scroll_anchors_);
			if (liveEditingHighlights::setReviewMarks(left_->bufferView(), std::move(removed.marks)))
				left_->bufferView().processUpdateFlags(Update::ForceDraw);
		}
		showStatus({});
	}

	void applyVersion(Version version);
	void addRecordedRevision(QString const & id);
	bool sourceStillActive() const;

	GuiView & view_;
	QPointer<GuiWorkArea> source_;
	QString const document_;
	QComboBox * revisions_ = nullptr;
	QCheckBox * scroll_lock_ = nullptr;
	QPushButton * restore_ = nullptr;
	QPushButton * apply_ = nullptr;
	QLabel * status_ = nullptr;
	QVBoxLayout * left_layout_ = nullptr;
	QVBoxLayout * right_layout_ = nullptr;
	QTimer highlight_timer_;
	int selected_ = -1;
	QJsonObject entry_;
	QByteArray left_data_;
	QByteArray right_data_;
	DraftParagraphs baseline_;
	ReviewMarks codex_;
	std::vector<ScrollAnchor> scroll_anchors_;
	std::unique_ptr<Buffer> left_buffer_;
	std::unique_ptr<Buffer> after_buffer_;
	std::unique_ptr<Buffer> right_buffer_;
	std::unique_ptr<ReviewWorkArea> left_;
	std::unique_ptr<ReviewWorkArea> right_;
};


bool RevisionReview::sourceStillActive() const
{
	return source_ && view_.documentBufferView() == &source_->bufferView()
		&& toqstr(source_->bufferView().buffer().absFileName()) == document_;
}


void RevisionReview::addRecordedRevision(QString const & id)
{
	if (id.isEmpty() || revisions_->findData(id) != -1)
		return;
	QJsonObject const result = LiveEditingHistory::get(document_, id);
	if (!result.value("ok").toBool())
		return;
	QJsonObject const entry = result.value("entry").toObject();
	QSignalBlocker const blocked(revisions_);
	revisions_->insertItem(0, revisionLabel(entry), id);
	revisions_->setCurrentIndex(++selected_);
}


void RevisionReview::applyVersion(Version version)
{
	if (!right_buffer_)
		return;
	QApplication::inputMethod()->commit();
	highlight_timer_.stop();
	updateDraftMarks();
	restoreSource();
	if (!sourceStillActive()) {
		showStatus(qt_("The original document is no longer active."));
		return;
	}
	QJsonObject const current = live::handleLiveRequest(view_, {{"op", "snapshot"}});
	if (!current.value("ok").toBool()) {
		showStatus(errorMessage(current, qt_("The original document is no longer available.")));
		return;
	}

	bool const right = version == Version::Right;
	QByteArray chosen = right ? right_data_ : left_data_;
	if (right && !right_buffer_->isClean()) {
		std::ostringstream native;
		if (!right_buffer_->write(native)) {
			showStatus(qt_("LyX could not serialize the right draft."));
			return;
		}
		chosen = QByteArray::fromStdString(native.str());
	}
	auto const markRightApplied = [&] {
		if (right) {
			right_data_ = chosen;
			right_buffer_->markClean();
		}
	};
	QString const source = QString::fromUtf8(chosen);
	if (current.value("snapshot").toString() == source) {
		markRightApplied();
		showStatus(qt_("The live document already matches the selected version."));
		return;
	}

	QString const action = right ? apply_->text() : restore_->text();
	QString const question = right
		? qt_("Replace the entire live document with the version shown on the right, including your draft edits?")
		: qt_("Replace the entire live document with the version shown on the left, before this revision?");
	QMessageBox confirm(QMessageBox::Question, action, question, QMessageBox::Cancel, this);
	confirm.setTextFormat(Qt::PlainText);
	confirm.setInformativeText(qt_("This may replace newer live edits. LyX records a new revision and keeps the previous document available through Undo. Save the live document to write the change to disk."));
	QPushButton * const proceed = confirm.addButton(action, QMessageBox::AcceptRole);
	confirm.setDefaultButton(QMessageBox::Cancel);
	confirm.setEscapeButton(QMessageBox::Cancel);
	confirm.exec();
	if (confirm.clickedButton() != proceed)
		return;
	if (!sourceStillActive()) {
		showStatus(qt_("The original document is no longer active."));
		return;
	}

	QString const title = entry_.value("name").toString().left(150);
	QString const name = right ? qt_("Apply right version of %1").arg(title)
		: qt_("Restore left version of %1").arg(title);
	QJsonObject const result = live::handleLiveSourceRestore(view_,
		{{"document", current.value("document").toObject().value("id")},
		 {"expectedSourceHash", current.value("sourceHash")}, {"source", source},
		 {"name", name}, {"revisionSource", entry_.value("id")},
		 {"requestId", QUuid::createUuid().toString(QUuid::WithoutBraces)}});
	if (!result.value("ok").toBool()) {
		QJsonValue const error = result.value("error");
		if (error == QStringLiteral("source_changed") || error == QStringLiteral("document_changed"))
			showStatus(qt_("The live document changed while you were confirming. Review it and try again."));
		else
			showStatus(errorMessage(result, qt_("The selected version could not be applied.")));
		return;
	}
	markRightApplied();
	if (!result.value("applied").toBool()) {
		showStatus(qt_("The live document already matches the selected version."));
		return;
	}
	if (result.value("recoveryRequired").toBool()) {
		showStatus(qt_("The selected version was applied. Revision history requires recovery.")
			+ QStringLiteral(" ") + result.value("journalError").toString());
		restore_->setEnabled(false);
		apply_->setEnabled(false);
		return;
	}
	addRecordedRevision(result.value("revision").toString());
	showStatus(qt_("Recorded revision \"%1\". Save the live document to write the changes to disk.").arg(name));
}


QIcon swatch(QColor const & color)
{
	return paintedIcon(QSize(44, 17), [color](QPainter & painter, QSize const & size) {
		painter.setPen(color.darker(145));
		painter.setBrush(color);
		painter.drawRect(QRect(QPoint(), size).adjusted(0, 0, -1, -1));
	});
}

} // namespace


struct OverleafSyncInsertions {
	std::unique_ptr<Buffer> after;
	ReviewMarks added;
};


std::shared_ptr<OverleafSyncInsertions const> overleafSyncInsertions(Buffer const & current,
	QByteArray const & before_data, QByteArray const & after_data)
{
	if (before_data == after_data)
		return {};
	auto before = snapshotBuffer(current, before_data, true);
	auto after = snapshotBuffer(current, after_data, true);
	if (!before || !after)
		return {};

	HighlightedChanges added;
	ReviewDifference(nullptr, &added, nullptr, Mark::Overleaf).compare(before->paragraphs(),
		after->paragraphs(), scrollAnchors(*before, *after, true));
	if (added.marks.text.empty() && added.marks.boundaries.empty())
		return {};
	return std::make_shared<OverleafSyncInsertions>(OverleafSyncInsertions{
		std::move(after), std::move(added.marks)});
}


ReviewMarks overleafSyncInsertionMarks(Buffer const & current, OverleafSyncInsertions const & sync)
{
	HighlightedChanges carried;
	ReviewDifference(nullptr, &carried, &sync.added, Mark::Overleaf).compare(
		sync.after->paragraphs(), current.paragraphs(), scrollAnchors(*sync.after, current, true));
	return std::move(carried.marks);
}


liveEditingHighlights::ReviewMarks liveRevisionInsertionMarks(Buffer const & current,
	QByteArray const & beforeData, QByteArray const & afterData, QString const & afterHash,
	QJsonArray const & changes)
{
	auto before = snapshotBuffer(current, beforeData, true);
	if (!before)
		return {};

	HighlightedChanges added;
	if (live::matchesSourceHash(current, afterHash)) {
		ReviewDifference(nullptr, &added).compare(before->paragraphs(),
			current.paragraphs(), scrollAnchors(*before, current, changes));
		return std::move(added.marks);
	}

	// Carry only saved additions that still match the current document.
	auto after = snapshotBuffer(current, afterData, true);
	if (!after)
		return {};
	ReviewDifference(nullptr, &added).compare(before->paragraphs(),
		after->paragraphs(), scrollAnchors(*before, *after, changes));
	if (added.marks.text.empty())
		return {};
	HighlightedChanges currentMarks;
	ReviewDifference(nullptr, &currentMarks, &added.marks).compare(after->paragraphs(),
		current.paragraphs(), scrollAnchors(*after, current, changes));
	ReviewMarks result;
	for (auto & [id, ranges] : currentMarks.marks.text) {
		ranges.erase(std::remove_if(ranges.begin(), ranges.end(), [](TextRange const & range) {
			return range.mark != Mark::Codex;
		}), ranges.end());
		if (!ranges.empty())
			result.text.emplace(id, std::move(ranges));
	}
	return result;
}


void showLiveEditingReview(GuiView & view)
{
	GuiWorkArea * const source = view.currentMainWorkArea();
	if (!source)
		return;
	RevisionReview dialog(view, *source);
	dialog.exec();
}


void showLiveEditingColors(QWidget * parent)
{
	ReviewDialogWindow dialog(parent);
	dialog.setWindowTitle(qt_("Revision Review Colors"));
	dialog.setMinimumWidth(380);
	auto * layout = new QVBoxLayout(&dialog);
	auto * form = new QFormLayout;
	layout->addLayout(form);
	layout->addStretch(1);
	std::array<Mark, 3> const settings{Mark::Removed, Mark::Codex, Mark::User};
	std::array<QString, 3> const names{qt_("Original paragraph"), qt_("Codex revision"), qt_("Your draft")};
	std::array<QPushButton *, 3> buttons{};
	std::array<QColor, 3> colors{};
	for (size_t i = 0; i < settings.size(); ++i) {
		colors[i] = liveEditingHighlights::color(settings[i]);
		buttons[i] = new QPushButton(colors[i].name(), &dialog);
		buttons[i]->setAccessibleName(names[i]);
		buttons[i]->setIcon(swatch(colors[i]));
		buttons[i]->setIconSize(QSize(44, 17));
		buttons[i]->setAutoDefault(false);
		form->addRow(names[i], buttons[i]);
		QObject::connect(buttons[i], &QPushButton::clicked, &dialog, [&, i] {
			QColor const chosen = QColorDialog::getColor(colors[i], &dialog, names[i]);
			if (!chosen.isValid())
				return;
			colors[i] = chosen;
			buttons[i]->setText(chosen.name());
			buttons[i]->setIcon(swatch(chosen));
		});
	}

	auto * actions = new QDialogButtonBox(QDialogButtonBox::RestoreDefaults | QDialogButtonBox::Ok
		| QDialogButtonBox::Cancel, &dialog);
	layout->addWidget(actions);
	QObject::connect(actions, &QDialogButtonBox::accepted, &dialog, &QDialog::accept);
	QObject::connect(actions, &QDialogButtonBox::rejected, &dialog, &QDialog::reject);
	QObject::connect(actions->button(QDialogButtonBox::RestoreDefaults), &QPushButton::clicked, &dialog, [&] {
		for (size_t i = 0; i < settings.size(); ++i) {
			colors[i] = liveEditingHighlights::defaultColor(settings[i]);
			buttons[i]->setText(colors[i].name());
			buttons[i]->setIcon(swatch(colors[i]));
		}
	});
	if (dialog.exec() == QDialog::Accepted)
		for (size_t i = 0; i < settings.size(); ++i)
			liveEditingHighlights::setColor(settings[i], colors[i]);
}

} // namespace lyx::frontend

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

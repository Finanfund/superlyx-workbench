// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include <config.h>

#include "LiveEditingDocument.h"

#include "GuiApplication.h"
#include "GuiView.h"
#include "GuiWorkArea.h"
#include "LiveEditingHistory.h"
#include "LiveEditingSyntax.h"

#include "Author.h"
#include "Buffer.h"
#include "BufferList.h"
#include "BufferParams.h"
#include "BufferView.h"
#include "Changes.h"
#include "Cursor.h"
#include "ErrorList.h"
#include "Font.h"
#include "frontends/WorkAreaManager.h"
#include "Layout.h"
#include "LiveEditingDiff.h"
#include "ParIterator.h"
#include "Paragraph.h"
#include "ParagraphList.h"
#include "ParagraphParameters.h"
#include "Undo.h"

#include "insets/Inset.h"
#include "mathed/InsetMathHull.h"
#include "mathed/MathData.h"
#include "support/FileName.h"
#include "support/ExceptionMessage.h"
#include "support/qstring_helpers.h"

#include <QCryptographicHash>
#include <QDir>
#include <QHash>
#include <QScopedValueRollback>
#include <QSet>
#include <QThread>
#include <QUuid>

#include <algorithm>
#include <climits>
#include <locale>
#include <map>
#include <memory>
#include <set>
#include <sstream>
#include <string_view>
#include <utility>
#include <vector>

namespace lyx {
namespace frontend {
namespace live {

namespace {

int const MaxRead = 200;
int const DefaultRead = 40;
int const MaxEdits = 100;
int const MaxReplacement = 128 * 1024;
int const MaxSourceSize = 12 * 1024 * 1024;

QString const anchorPrefix = QStringLiteral("\u27e6LYX:");
bool editing = false;

QString digest(std::string const & data)
{
	QByteArray const bytes = QByteArray::fromRawData(data.data(), data.size());
	return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

void writeField(std::ostream & out, std::string const & value)
{
	out << value.size() << ':' << value;
}

bool editableTextInset(InsetCode code)
{
	switch (code) {
	case TEXT_CODE:
	case FOOT_CODE:
	case MARGIN_CODE:
	case CAPTION_CODE:
	case ARG_CODE:
	case CELL_CODE:
	case TABULAR_CODE:
	case BRANCH_CODE:
	case BOX_CODE:
	case FLOAT_CODE:
	case WRAP_CODE:
	case FLEX_CODE:
	case NOTE_CODE:
		return true;
	default:
		return false;
	}
}

std::string insetState(Inset const & inset)
{
	std::ostringstream native;
	native.imbue(std::locale::classic());
	inset.write(native);
	return native.str();
}

std::string insetShell(Inset const & inset)
{
	std::string const state = insetState(inset);
	if (!editableTextInset(inset.lyxCode()))
		return state;

	// Native paragraph delimiters cannot be written verbatim by the text
	// editor. Keep the wrapper attributes, while child paragraphs are hashed
	// on their own so concurrent edits to them do not block parent prose.
	std::istringstream source(state);
	std::string shell;
	std::string line;
	int level = 0;
	while (std::getline(source, line)) {
		if (line.compare(0, 14, "\\begin_layout ") == 0)
			++level;
		else if (line == "\\end_layout" && level)
			--level;
		else if (!level && !line.empty() && line.compare(0, 7, "status ") != 0
		         && line != "\\begin_deeper" && line != "\\end_deeper")
			shell += line + '\n';
	}
	return shell;
}

bool plainCharacter(char_type c)
{
	return c >= 0x20 && !(c >= 0x7f && c <= 0x9f)
		&& !(c >= 0xd800 && c <= 0xdfff) && c != 0x2028 && c != 0x2029
		&& c <= 0x10ffff;
}

QString bufferSession(Buffer const & buffer)
{
	static QByteArray const process = QUuid::createUuid().toRfc4122();
	return digest(process.toStdString() + buffer.temppath() + ':'
	              + std::to_string(reinterpret_cast<quintptr>(&buffer))).left(32);
}

bool available(Buffer const & buffer)
{
	return !buffer.isInternal() && !buffer.isClone() && !buffer.isClosing()
		&& buffer.isFullyLoaded() && !buffer.temppath().empty();
}

QString paragraphId(QString const & session, Paragraph const & paragraph)
{
	return session + QLatin1Char(':') + QString::number(paragraph.id());
}

QJsonObject metadata(Buffer const & buffer)
{
	return {{QStringLiteral("id"), bufferSession(buffer)},
	        {QStringLiteral("path"), toqstr(buffer.absFileName())},
	        {QStringLiteral("title"), toqstr(buffer.fileName().onlyFileName())},
	        {QStringLiteral("revision"), buffer.id()},
	        {QStringLiteral("dirty"), !buffer.isClean()},
	        {QStringLiteral("readOnly"), buffer.isReadonly()},
	        {QStringLiteral("trackChanges"), buffer.params().track_changes},
	        {QStringLiteral("unnamed"), buffer.isUnnamed()}};
}

QJsonObject error(QString const & code, QString const & message,
                  QJsonObject const & document = {})
{
	QJsonObject result{{QStringLiteral("ok"), false},
	                   {QStringLiteral("error"), code},
	                   {QStringLiteral("message"), message}};
	if (!document.isEmpty())
		result.insert(QStringLiteral("document"), document);
	return result;
}

Buffer * currentBuffer(GuiView & view)
{
	BufferView * bv = view.documentBufferView();
	return bv && available(bv->buffer()) ? &bv->buffer() : nullptr;
}

Buffer * selectBuffer(GuiView & view, QString const & id)
{
	if (id.isEmpty())
		return currentBuffer(view);
	for (Buffer * buffer : theBufferList())
		if (available(*buffer) && bufferSession(*buffer) == id)
			return buffer;
	return nullptr;
}

BufferView * findBufferView(GuiView & view, Buffer & buffer)
{
	if (view.documentBufferView() && &view.documentBufferView()->buffer() == &buffer)
		return view.documentBufferView();
	if (GuiWorkArea * area = view.workArea(buffer))
		return &area->bufferView();
	for (int id : theGuiApp()->viewIds()) {
		GuiView & candidate = theGuiApp()->view(id);
		for (GuiWorkArea * area : candidate.findChildren<GuiWorkArea *>())
			if (&area->bufferView().buffer() == &buffer)
				return &area->bufferView();
	}
	return nullptr;
}

QString readOnlyReason(DocIterator const & position)
{
	Paragraph const & paragraph = position.paragraph();
	if (paragraph.id() < 0)
		return QStringLiteral("This paragraph has no native identity.");
	if (paragraph.isPassThru() || paragraph.parbreakIsNewline())
		return QStringLiteral("This layout contains literal code or uses paragraph breaks as line breaks.");
	if (paragraph.layout().labeltype == LABEL_MANUAL)
		return QStringLiteral("This layout has a manually editable label.");
	if (paragraph.isChanged())
		return QStringLiteral("This paragraph already contains tracked changes.");
	for (size_t level = 1; level < position.depth(); ++level)
		if (!editableTextInset(position[level].inset().lyxCode()))
			return QStringLiteral("This paragraph is inside a protected native inset.");
	return {};
}

struct TextSegment {
	pos_type start;
	docstring text;
	Font font;
};

struct Anchor {
	QString token;
	QString kind;
	QString display;
};

struct Projection {
	std::vector<TextSegment> segments;
	std::vector<Anchor> anchors;
	QString reason;
	bool hasFormatBoundary = false;

	QString text() const
	{
		QString result;
		for (size_t i = 0; i < segments.size(); ++i) {
			if (i)
				result += anchors[i - 1].token;
			result += toqstr(segments[i].text);
		}
		return result;
	}

	QString display() const
	{
		QString result;
		for (size_t i = 0; i < segments.size(); ++i) {
			if (i)
				result += anchors[i - 1].display;
			result += toqstr(segments[i].text);
		}
		return result;
	}

	void addAnchor(QString const & kind, QString const & display)
	{
		QString const token = anchorPrefix + QString::number(anchors.size() + 1)
			+ QStringLiteral("\u27e7");
		anchors.push_back({token, kind, display});
	}
};

Projection project(DocIterator const & position)
{
	Paragraph const & paragraph = position.paragraph();
	BufferParams const & params = position.buffer()->params();
	Projection out;
	out.reason = readOnlyReason(position);
	TextSegment segment{0, {}, paragraph.getFontSettings(params, 0)};
	for (pos_type pos = 0; pos < paragraph.size(); ++pos) {
		char_type const c = paragraph.getChar(pos);
		Inset const * inset = paragraph.getInset(pos);
		if (inset || !plainCharacter(c)) {
			out.segments.push_back(std::move(segment));
			if (inset) {
				QString const kind = toqstr(insetName(inset->lyxCode()));
				QString const summary = editableTextInset(inset->lyxCode()) ? QString()
					: toqstr(paragraph.asString(pos, pos + 1, AS_STR_INSETS)).simplified().left(240);
				out.addAnchor(kind, summary.isEmpty()
					? QStringLiteral("[") + kind + QLatin1Char(']') : summary);
			} else {
				out.addAnchor(QStringLiteral("special"), QStringLiteral("[special character]"));
			}
			segment = {pos + 1, {}, paragraph.getFontSettings(params, pos + 1)};
			continue;
		}
		Font const & font = paragraph.getFontSettings(params, pos);
		if (!segment.text.empty() && segment.font != font) {
			out.segments.push_back(std::move(segment));
			out.addAnchor(QStringLiteral("format"), {});
			out.hasFormatBoundary = true;
			segment = {pos, {}, font};
		}
		segment.font = font;
		segment.text.push_back(c);
	}
	out.segments.push_back(std::move(segment));
	if (out.reason.isEmpty()) {
		for (TextSegment const & span : out.segments) {
			if (toqstr(span.text).contains(anchorPrefix)) {
				out.reason = QStringLiteral("Paragraph text contains live editing anchor syntax.");
				break;
			}
		}
	}
	return out;
}

QJsonObject record(DocIterator const & position, int index, QString const & session,
                   Projection const & projection)
{
	Buffer const & buffer = *position.buffer();
	Paragraph const & paragraph = position.paragraph();
	QJsonArray anchors;
	for (Anchor const & anchor : projection.anchors)
		anchors.append(QJsonObject{{QStringLiteral("token"), anchor.token},
		                           {QStringLiteral("kind"), anchor.kind},
		                           {QStringLiteral("display"), anchor.display}});
	QJsonObject result{{QStringLiteral("id"), paragraphId(session, paragraph)},
	                   {QStringLiteral("nativeId"), paragraph.id()},
	                   {QStringLiteral("hash"), paragraphHash(buffer, paragraph)},
	                   {QStringLiteral("nativeHash"), nativeParagraphHash(buffer, paragraph)},
	                   {QStringLiteral("index"), index},
	                   {QStringLiteral("depth"), static_cast<int>(position.depth() - 1)},
	                   {QStringLiteral("path"), paragraphPath(position)},
	                   {QStringLiteral("layout"), toqstr(paragraph.layout().name())},
	                   {QStringLiteral("tocLevel"), paragraph.layout().toclevel},
	                   {QStringLiteral("text"), projection.text()},
	                   {QStringLiteral("display"), projection.display()},
	                   {QStringLiteral("anchors"), anchors},
	                   {QStringLiteral("editable"), projection.reason.isEmpty()}};
	if (!projection.reason.isEmpty())
		result.insert(QStringLiteral("reason"), projection.reason);
	return result;
}

QJsonObject errorField(QString const & message, QJsonObject const & document)
{
	return error(QStringLiteral("invalid_request"), message, document);
}

bool wholeNumber(QJsonValue const & value, int fallback, int min, int max, int & out)
{
	out = value.isUndefined() ? fallback : value.toInt(-1);
	return out >= min && out <= max;
}

QJsonObject readParagraphs(Buffer & buffer, QJsonObject const & document,
                           QJsonObject const & request, bool outline)
{
	QJsonValue const queryValue = request.value(QStringLiteral("query"));
	QJsonValue const idsValue = request.value(QStringLiteral("ids"));
	if ((!queryValue.isUndefined() && !queryValue.isString())
	    || (!idsValue.isUndefined() && !idsValue.isArray()))
		return errorField(QStringLiteral("query must be text and ids must be an array."), document);
	QString const query = queryValue.toString();
	QJsonArray const ids = idsValue.toArray();
	QSet<QString> accepted;
	for (QJsonValue const id : ids) {
		if (!id.isString() || id.toString().isEmpty())
			return errorField(QStringLiteral("Each paragraph id must be a nonempty string."), document);
		accepted.insert(id.toString());
	}
	int offset;
	int limit;
	if (!wholeNumber(request.value(QStringLiteral("offset")), 0, 0, INT_MAX, offset)
	    || !wholeNumber(request.value(QStringLiteral("limit")), DefaultRead, 1, MaxRead, limit))
		return errorField(QStringLiteral("offset must be nonnegative and limit must be between 1 and 200."), document);
	QString const session = document.value(QStringLiteral("id")).toString();
	QJsonArray records;
	int total = 0;
	int index = 0;
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it, ++index) {
		if (outline && it->layout().toclevel == Layout::NOT_IN_TOC)
			continue;
		if (!idsValue.isUndefined() && !accepted.contains(paragraphId(session, *it)))
			continue;
		if (query.isEmpty() && (total < offset || records.size() >= limit)) {
			++total;
			continue;
		}
		Projection const projection = project(it);
		if (!query.isEmpty() && !projection.display().contains(query, Qt::CaseInsensitive)
		    && !projection.text().contains(query, Qt::CaseInsensitive))
			continue;
		if (total++ >= offset && records.size() < limit)
			records.append(record(it, index, session, projection));
	}
	int const count = static_cast<int>(records.size());
	QJsonObject result{{QStringLiteral("ok"), true},
	                   {QStringLiteral("document"), document},
	                   {QStringLiteral("paragraphs"), records},
	                   {QStringLiteral("total"), total},
	                   {QStringLiteral("paragraphCount"), index},
	                   {QStringLiteral("offset"), offset},
	                   {QStringLiteral("nextOffset"), count < total - offset
			                  ? QJsonValue(offset + count) : QJsonValue(QJsonValue::Null)}};
	if (outline)
		result.insert(QStringLiteral("outline"), records);
	return result;
}

bool snapshot(Buffer const & buffer, QString & output)
{
	QByteArray const native = nativeDocumentSnapshot(buffer);
	if (native.isNull())
		return false;
	output = QString::fromUtf8(native);
	return true;
}

std::vector<std::string_view> sourceParagraphs(QByteArray const & source)
{
	std::vector<std::string_view> paragraphs;
	bool body = false;
	int depth = 0;
	size_t firstOffset = 0;
	std::string_view const text(source.constData(), source.size());
	for (size_t offset = 0; offset < text.size();) {
		size_t const newline = text.find('\n', offset);
		size_t const past = newline == std::string_view::npos ? text.size() : newline + 1;
		std::string_view token = text.substr(offset, past - offset);
		size_t const first = token.find_first_not_of(" \t\r\n");
		if (first != std::string_view::npos)
			token = token.substr(first, token.find_last_not_of(" \t\r\n") - first + 1);

		if (!body) {
			body = token == "\\begin_body";
		} else if (token == "\\end_body") {
			break;
		} else if (token.substr(0, 14) == "\\begin_layout ") {
			if (depth++ == 0)
				firstOffset = offset;
		} else if (token == "\\end_layout" && depth > 0 && --depth == 0) {
			paragraphs.push_back(text.substr(firstOffset, past - firstOffset));
		}
		offset = past;
	}
	return paragraphs;
}

bool validHash(QString const & hash)
{
	if (hash.size() != 64)
		return false;
	for (QChar c : hash)
		if ((c < QLatin1Char('0') || c > QLatin1Char('9'))
		    && (c < QLatin1Char('a') || c > QLatin1Char('f')))
			return false;
	return true;
}

struct Replacement {
	pos_type start;
	pos_type removed;
	docstring inserted;
	Font font;
	std::vector<Font> styles;
};

struct FontEdit {
	pos_type position;
	Font style;
};

struct MathEdit {
	MathData * live;
	std::unique_ptr<MathData> draft;
};

struct Edit {
	DocIterator position;
	std::vector<Replacement> replacements;
	std::vector<FontEdit> fonts;
	std::vector<MathEdit> math;

	bool empty() const { return replacements.empty() && fonts.empty() && math.empty(); }
};

QString planReplacement(Projection const & before, QString const & text,
                        Projection & after, std::vector<Replacement> & replacements)
{
	decltype(text.size()) start = 0;
	for (size_t i = 0; i < before.segments.size(); ++i) {
		auto const end = i < before.anchors.size()
			? text.indexOf(before.anchors[i].token, start) : text.size();
		if (end < 0)
			return QStringLiteral("Keep each protected anchor exactly once and in the original order.");
		QString const incoming = text.mid(start, end - start);
		if (incoming.contains(anchorPrefix))
			return QStringLiteral("Keep each protected anchor exactly once and in the original order.");
		docstring const proposed = qstring_to_ucs4(incoming);
		if (toqstr(proposed) != incoming
		    || !std::all_of(proposed.begin(), proposed.end(), plainCharacter))
			return QStringLiteral("Replacement must be valid Unicode on one line without control characters.");
		TextSegment const & span = before.segments[i];
		if (before.hasFormatBoundary && proposed.empty() && !span.text.empty())
			return QStringLiteral("Keep text in every pre-existing formatting span.");
		after.segments[i].text = proposed;
		if (i < before.anchors.size())
			start = end + before.anchors[i].token.size();
		auto const changes = liveEditingDiff::changedSpans(span.text.size(), proposed.size(),
			[&](size_t a, size_t b) { return span.text[a] == proposed[b]; });
		for (auto const & change : changes)
			replacements.push_back({span.start + pos_type(change.beforeBegin),
				pos_type(change.beforeEnd - change.beforeBegin),
				proposed.substr(change.afterBegin, change.afterEnd - change.afterBegin), span.font, {}});
	}
	return {};
}

struct NativeAnchor {
	pos_type offset;
	Inset const * inset;
};

std::vector<NativeAnchor> nativeAnchors(Paragraph const & paragraph)
{
	std::vector<NativeAnchor> anchors;
	for (pos_type pos = 0; pos < paragraph.size(); ++pos) {
		Inset const * inset = paragraph.getInset(pos);
		if (inset || !plainCharacter(paragraph.getChar(pos)))
			anchors.push_back({pos, inset});
	}
	anchors.push_back({paragraph.size(), nullptr});
	return anchors;
}

std::string paragraphLayoutState(Paragraph const & paragraph)
{
	std::ostringstream native;
	native.imbue(std::locale::classic());
	writeField(native, to_utf8(paragraph.layout().name()));
	native << paragraph.getDepth() << '\n';
	paragraph.params().write(native);
	return native.str();
}

std::string mathShell(InsetMathHull const & hull)
{
	InsetMathHull shell(nullptr);
	shell = hull;
	for (idx_type i = 0; i < shell.nargs(); ++i)
		shell.cell(i).clear();
	return insetState(shell);
}

bool stageMath(Inset & live, Inset const & baseline, Inset const & replacement,
               Edit & edit)
{
	InsetMath * liveMath = live.asInsetMath();
	InsetMath const * baselineMath = baseline.asInsetMath();
	InsetMath const * draftMath = replacement.asInsetMath();
	if (!liveMath || !baselineMath || !draftMath)
		return false;
	InsetMathHull * hull = liveMath->asHullInset();
	InsetMathHull const * before = baselineMath->asHullInset();
	InsetMathHull const * after = draftMath->asHullInset();
	if (!hull || !before || !after || before->getType() != after->getType()
	    || before->nrows() != after->nrows() || before->ncols() != after->ncols()
	    || before->nargs() != after->nargs() || mathShell(*before) != mathShell(*after))
		return false;
	for (idx_type i = 0; i < hull->nargs(); ++i) {
		MathData const & source = after->cell(i);
		std::unique_ptr<MathData> staged(new MathData(edit.position.buffer(), source.begin(), source.end()));
		edit.math.push_back({&hull->cell(i), std::move(staged)});
	}
	return true;
}

void stageStyledText(Paragraph const & live, pos_type start, pos_type end,
                     Paragraph const & draft, pos_type draftStart, pos_type draftEnd,
                     Edit & edit)
{
	BufferParams const & current = edit.position.buffer()->params();
	BufferParams const & replacement = draft.inInset().buffer().params();
	auto const changes = liveEditingDiff::changedSpans(end - start, draftEnd - draftStart,
		[&](size_t a, size_t b) { return live.getChar(start + pos_type(a)) == draft.getChar(draftStart + pos_type(b)); });
	pos_type oldPos = start;
	pos_type newPos = draftStart;
	auto const stageFontsBefore = [&](pos_type limit) {
		for (; oldPos < limit; ++oldPos, ++newPos) {
			Font const style = draft.getFontSettings(replacement, newPos);
			if (style != live.getFontSettings(current, oldPos))
				edit.fonts.push_back({oldPos, style});
		}
	};
	for (auto const & change : changes) {
		stageFontsBefore(start + pos_type(change.beforeBegin));
		Replacement text{oldPos, pos_type(change.beforeEnd - change.beforeBegin), {}, Font(), {}};
		for (; newPos < draftStart + pos_type(change.afterEnd); ++newPos) {
			text.inserted.push_back(draft.getChar(newPos));
			text.styles.push_back(draft.getFontSettings(replacement, newPos));
		}
		edit.replacements.push_back(std::move(text));
		oldPos = start + pos_type(change.beforeEnd);
	}
	stageFontsBefore(end);
}

QString planNativeReplacement(NativeParagraphEdit const & draft, Edit & edit,
                              Projection & after)
{
	Paragraph & live = edit.position.paragraph();
	Paragraph const & baseline = *draft.baseline;
	Paragraph const & replacement = *draft.replacement;
	Buffer const & baselineBuffer = baseline.inInset().buffer();
	Buffer const & draftBuffer = replacement.inInset().buffer();
	if (paragraphHash(baselineBuffer, baseline) != draft.hash)
		return QStringLiteral("The review baseline does not match the expected live paragraph.");
	if (paragraphLayoutState(baseline) != paragraphLayoutState(replacement))
		return QStringLiteral("This review changed the paragraph layout or paragraph settings.");
	if (replacement.isChanged() || replacement.size() > MaxReplacement)
		return QStringLiteral("This review paragraph contains tracked changes or exceeds the edit limit.");
	DocIterator const draftPosition = draftBuffer.getParFromID(replacement.id());
	if (!draftPosition || &draftPosition.paragraph() != &replacement)
		return QStringLiteral("The edited draft paragraph cannot be identified in its native buffer.");
	after = project(draftPosition);
	if (!after.reason.isEmpty())
		return after.reason;

	std::vector<NativeAnchor> const original = nativeAnchors(baseline);
	std::vector<NativeAnchor> const desired = nativeAnchors(replacement);
	if (original.size() != desired.size())
		return QStringLiteral("This review added or removed a protected native inset or special character.");
	pos_type start = 0;
	pos_type draftStart = 0;
	for (size_t i = 0; i < original.size(); ++i) {
		NativeAnchor const & before = original[i];
		NativeAnchor const & afterAnchor = desired[i];
		stageStyledText(live, start, before.offset, replacement, draftStart, afterAnchor.offset, edit);
		if (i + 1 == original.size())
			break;
		if (before.inset && afterAnchor.inset && before.inset->lyxCode() == afterAnchor.inset->lyxCode()) {
			if (insetShell(*before.inset) != insetShell(*afterAnchor.inset)
			    && !stageMath(*live.getInset(before.offset), *before.inset, *afterAnchor.inset, edit))
				return QStringLiteral("This review changed a protected native inset or the structure of a formula.");
		} else if (before.inset || afterAnchor.inset
		           || baseline.getChar(before.offset) != replacement.getChar(afterAnchor.offset)) {
			return QStringLiteral("This review changed the order or kind of protected native anchors.");
		}
		Font const style = replacement.getFontSettings(draftBuffer.params(), afterAnchor.offset);
		if (style != live.getFontSettings(edit.position.buffer()->params(), before.offset))
			edit.fonts.push_back({before.offset, style});
		start = before.offset + 1;
		draftStart = afterAnchor.offset + 1;
	}
	return {};
}

QJsonObject conflict(QString const & id, QString const & reason, QString const & message,
                     QString const & hash, QJsonObject const & current = {})
{
	QJsonObject value{{QStringLiteral("id"), id},
	                  {QStringLiteral("reason"), reason},
	                  {QStringLiteral("message"), message},
	                  {QStringLiteral("expectedHash"), hash}};
	if (!current.isEmpty())
		value.insert(QStringLiteral("current"), current);
	return value;
}

bool validEdits(QJsonArray const & edits)
{
	if (edits.isEmpty() || edits.size() > MaxEdits)
		return false;
	QSet<QString> seen;
	for (QJsonValue const item : edits) {
		QJsonObject const edit = item.toObject();
		QString const id = edit.value(QStringLiteral("id")).toString();
		QString const hash = edit.value(QStringLiteral("hash")).toString();
		QJsonValue const replacement = edit.value(QStringLiteral("replacement"));
		if (id.isEmpty() || seen.contains(id) || !validHash(hash) || !replacement.isString()
		    || replacement.toString().size() > MaxReplacement)
			return false;
		seen.insert(id);
	}
	return true;
}

struct IndexedParagraph {
	DocIterator position;
	int index;
};

void insertReplacement(Paragraph & paragraph, Replacement const & replacement)
{
	if (replacement.styles.empty()) {
		paragraph.insert(replacement.start, replacement.inserted, replacement.font, Change());
	} else {
		for (size_t i = 0; i < replacement.styles.size(); ++i)
			paragraph.insertChar(replacement.start + pos_type(i),
				replacement.inserted[i], replacement.styles[i], Change());
	}
}

void applyEdits(GuiView & view, Buffer & buffer, std::vector<Edit> const & edits)
{
	std::set<pit_type> affected;
	for (Edit const & edit : edits)
		affected.insert(edit.position.bottom().pit());
	CursorData const undoPosition(doc_iterator_begin(&buffer));
	BufferView * bv = findBufferView(view, buffer);
	CursorData const & cursor = bv ? static_cast<CursorData const &>(bv->cursor()) : undoPosition;
	Undo & undo = buffer.undo();
	undo.finishUndo();
	undo.beginUndoGroup(cursor);
	// Record each outer paragraph before touching any child inset. This gives
	// one undo unit even when the same batch edits both an inset and its parent.
	for (auto it = affected.begin(); it != affected.end();) {
		pit_type const first = *it++;
		pit_type last = first;
		while (it != affected.end() && *it == last + 1)
			last = *it++;
		undo.recordUndo(undoPosition, first, last);
	}
	buffer.workAreaManager().prepareForDocumentReplacement();
	for (Edit const & edit : edits) {
		DocIterator position = edit.position;
		Paragraph & paragraph = position.paragraph();
		for (FontEdit const & font : edit.fonts)
			paragraph.setFont(font.position, font.style);
		for (MathEdit const & math : edit.math)
			math.live->swap(*math.draft);
		for (auto it = edit.replacements.rbegin(); it != edit.replacements.rend(); ++it) {
			position.pos() = it->start;
			if (it->removed) {
				paragraph.eraseChars(it->start, it->start + it->removed, false);
				buffer.updateCursorsAfterDeletion(position, static_cast<int>(it->removed));
			}
			if (!it->inserted.empty()) {
				insertReplacement(paragraph, *it);
				buffer.updateCursorsAfterInsertion(position, static_cast<int>(it->inserted.size()));
			}
		}
		paragraph.setBeginOfBody();
		paragraph.updateWords();
	}
	buffer.workAreaManager().finishDocumentReplacement();
	undo.endUndoGroup(cursor);
	undo.finishUndo();
	buffer.updateBuffer();
	buffer.updatePreviews();
	buffer.resetAutosaveTimers();
	buffer.changed(true);
}

QJsonObject editParagraphs(GuiView & view, Buffer & buffer, QJsonObject const & document,
                           QJsonObject const & request, bool apply,
                           JournalCallback const & begin, JournalCallback const & finish,
                           std::vector<NativeParagraphEdit> const * native = nullptr)
{
	QJsonArray const requested = request.value(QStringLiteral("edits")).toArray();
	QJsonValue const name = request.value(QStringLiteral("name"));
	if (!validEdits(requested) || (!name.isUndefined() && !name.isString()))
		return errorField(QStringLiteral("Supply 1–100 unique edits with id, lowercase SHA-256 hash, and replacement text (up to 131072 UTF-16 units each)."), document);
	if (buffer.isReadonly())
		return error(QStringLiteral("read_only"), QStringLiteral("This live document is read-only."), document);
	if (buffer.params().track_changes)
		return error(QStringLiteral("track_changes_enabled"), QStringLiteral("Live paragraph replacement requires Track Changes to be off."), document);

	QString const session = document.value(QStringLiteral("id")).toString();
	QHash<QString, std::vector<IndexedParagraph>> positions;
	int index = 0;
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it, ++index)
		positions[paragraphId(session, *it)].push_back({it, index});

	QJsonArray conflicts;
	QJsonArray changes;
	std::vector<Edit> edits;
	for (int requestIndex = 0; requestIndex < requested.size(); ++requestIndex) {
		QJsonObject const edit = requested.at(requestIndex).toObject();
		QString const id = edit.value(QStringLiteral("id")).toString();
		QString const expected = edit.value(QStringLiteral("hash")).toString();
		auto const found = positions.constFind(id);
		if (found == positions.cend()) {
			QJsonArray candidates;
			int matches = 0;
			for (auto it = positions.cbegin(); it != positions.cend(); ++it)
				for (IndexedParagraph const & candidate : it.value())
					if (paragraphHash(buffer, candidate.position.paragraph()) == expected) {
						++matches;
						if (candidates.size() < 5)
							candidates.append(record(candidate.position, candidate.index,
								session, project(candidate.position)));
					}
			QJsonObject result = conflict(id, matches > 1 ? QStringLiteral("ambiguous") : QStringLiteral("missing"),
				QStringLiteral("The original paragraph identity is no longer present. Re-read before targeting a candidate."), expected);
			result.insert(QStringLiteral("candidates"), candidates);
			conflicts.append(result);
			continue;
		}
		if (found.value().size() != 1) {
			QJsonArray candidates;
			for (IndexedParagraph const & candidate : found.value())
				if (candidates.size() < 5)
					candidates.append(record(candidate.position, candidate.index, session, project(candidate.position)));
			QJsonObject result = conflict(id, QStringLiteral("ambiguous"),
				QStringLiteral("This paragraph identity resolves to multiple live paragraphs."), expected);
			result.insert(QStringLiteral("candidates"), candidates);
			conflicts.append(result);
			continue;
		}
		IndexedParagraph const & indexed = found.value().front();
		Projection const before = project(indexed.position);
		QJsonObject const current = record(indexed.position, indexed.index, session, before);
		if (current.value(QStringLiteral("hash")).toString() != expected) {
			conflicts.append(conflict(id, QStringLiteral("changed"),
				QStringLiteral("The live paragraph changed since it was read."), expected, current));
			continue;
		}
		if (!before.reason.isEmpty()) {
			conflicts.append(conflict(id, QStringLiteral("protected"), before.reason, expected, current));
			continue;
		}
		Projection after = before;
		Edit prepared{indexed.position, {}, {}, {}};
		QString const invalid = native
			? planNativeReplacement((*native)[requestIndex], prepared, after)
			: planReplacement(before, edit.value(QStringLiteral("replacement")).toString(), after, prepared.replacements);
		if (!invalid.isEmpty()) {
			conflicts.append(conflict(id, QStringLiteral("invalid_replacement"), invalid, expected, current));
			continue;
		}
		if (prepared.empty())
			continue;
		edits.push_back(std::move(prepared));
		changes.append(QJsonObject{{QStringLiteral("id"), id},
		                           {QStringLiteral("nativeId"), current.value(QStringLiteral("nativeId"))},
		                           {QStringLiteral("hash"), expected},
		                           {QStringLiteral("nativeHash"), current.value(QStringLiteral("nativeHash"))},
		                           {QStringLiteral("index"), indexed.index},
		                           {QStringLiteral("path"), current.value(QStringLiteral("path"))},
		                           {QStringLiteral("layout"), current.value(QStringLiteral("layout"))},
		                           {QStringLiteral("before"), before.text()},
		                           {QStringLiteral("after"), after.text()},
		                           {QStringLiteral("beforeDisplay"), before.display()},
		                           {QStringLiteral("afterDisplay"), after.display()}});
	}
	if (!conflicts.isEmpty()) {
		QJsonObject result = error(QStringLiteral("conflict"),
			QStringLiteral("Re-read conflicting paragraphs and submit a new batch."), document);
		result.insert(QStringLiteral("conflicts"), conflicts);
		result.insert(QStringLiteral("applied"), false);
		return result;
	}

	QJsonObject result{{QStringLiteral("ok"), true},
	                   {QStringLiteral("applied"), false},
	                   {QStringLiteral("name"), name.toString()},
	                   {QStringLiteral("document"), document},
	                   {QStringLiteral("changes"), changes}};
	if (!apply || edits.empty())
		return result;
	if (!begin || !finish)
		return error(QStringLiteral("journal_required"), QStringLiteral("A live edit requires a history journal."), document);
	QString original;
	if (!snapshot(buffer, original))
		return error(QStringLiteral("snapshot_failed"), QStringLiteral("Could not capture the live document before applying."), document);
	QJsonObject journal = result;
	journal.insert(QStringLiteral("snapshot"), original);
	QString const journalError = begin(journal);
	if (!journalError.isEmpty())
		return error(QStringLiteral("journal_failed"), journalError, document);
	if (!theBufferList().isLoaded(&buffer) || !available(buffer) || metadata(buffer) != document)
		return error(QStringLiteral("document_changed"), QStringLiteral("The live document changed while the journal was prepared."), document);

	applyEdits(view, buffer, edits);
	for (size_t i = 0; i < edits.size(); ++i) {
		QJsonObject change = changes.at(static_cast<int>(i)).toObject();
		Paragraph const & paragraph = edits[i].position.paragraph();
		DocIterator const position = buffer.getParFromID(paragraph.id());
		change.insert(QStringLiteral("afterHash"), paragraphHash(buffer, paragraph));
		change.insert(QStringLiteral("afterNativeHash"), nativeParagraphHash(buffer, paragraph));
		if (position) {
			Projection const after = project(position);
			change.insert(QStringLiteral("afterPath"), paragraphPath(position));
			change.insert(QStringLiteral("after"), after.text());
			change.insert(QStringLiteral("afterDisplay"), after.display());
		}
		changes.replace(static_cast<int>(i), change);
	}
	result.insert(QStringLiteral("applied"), true);
	result.insert(QStringLiteral("document"), metadata(buffer));
	result.insert(QStringLiteral("changes"), changes);
	QString committed;
	QString finishError;
	if (snapshot(buffer, committed)) {
		journal = result;
		journal.insert(QStringLiteral("snapshot"), committed);
		finishError = finish(journal);
	} else {
		finishError = QStringLiteral("Could not capture the committed live document.");
	}
	if (!finishError.isEmpty()) {
		result.insert(QStringLiteral("recoveryRequired"), true);
		result.insert(QStringLiteral("journalError"), finishError);
	}
	return result;
}

QString sourceHash(QString const & source)
{
	return QString::fromLatin1(QCryptographicHash::hash(source.toUtf8(), QCryptographicHash::Sha256).toHex());
}


QJsonObject saveDocument(Buffer & buffer, QJsonObject const & document, QJsonObject const & request)
{
	if (!request.value("userAuthorized").toBool())
		return error("save-authorization-required", "Saving requires an explicit user request to save this document.", document);
	if (request.value("document").toString().isEmpty())
		return error("document-required", "Select the intended live document before saving.", document);
	QString const expectedPath = request.value("expectedDocumentPath").toString();
	if (expectedPath.isEmpty() || expectedPath != document.value("path").toString())
		return error("document-path-changed", "The document no longer matches the authorized path.", document);
	if (buffer.isUnnamed())
		return error("unnamed-document", "Save the unnamed document in LyX to choose a filename.", document);
	if (buffer.managedSyncInProgress())
		return error("editor-busy", "LyX is finishing a managed sync for this document.", document);
	if (buffer.undo().activeUndoGroup())
		return error("editor-busy", "LyX is finishing a native edit. Retry after that edit completes.", document);
	QJsonValue const expectedHash = request.value("expectedSourceHash");
	if (!expectedHash.isUndefined() && (!expectedHash.isString() || expectedHash.toString().size() != 64))
		return error("invalid-request", "expectedSourceHash must be a SHA-256 source hash.", document);

	support::FileName const & file = buffer.fileName();
	file.refresh();
	if (!file.exists())
		return error("document-file-missing", "The document file no longer exists on disk.", document);
	if (!file.isReadableFile() || !file.isWritable() || buffer.hasReadonlyFlag())
		return error("read_only", "This live document is read-only.", document);
	if (buffer.notifiesExternalModification() || buffer.isChecksumModified())
		return error("document-file-changed", "The disk file changed outside LyX. Resolve that change in LyX before saving.", document);

	QString source;
	if (!snapshot(buffer, source))
		return error("snapshot_failed", "Could not serialize the live document before saving.", document);
	QString const hash = sourceHash(source);
	if (!expectedHash.isUndefined() && expectedHash.toString() != hash) {
		QJsonObject changed = error("source_changed", "The live document changed. Read a new snapshot before saving.", document);
		changed.insert("sourceHash", hash);
		return changed;
	}

	bool const dirty = !buffer.isClean();
	if (dirty && !buffer.save(Buffer::SaveMode::ExistingDocument))
		return error("save_failed", "LyX could not save the document to the authorized path.", metadata(buffer));
	return {{"ok", true}, {"saved", dirty}, {"clean", true}, {"sourceHash", hash},
		{"status", dirty ? "saved" : "already-clean"}, {"document", metadata(buffer)}};
}


QString makeSourceProposal(QString const & original, QJsonObject const & request, QString & proposal)
{
	QJsonValue const source = request.value(QStringLiteral("source"));
	QJsonValue const replacements = request.value(QStringLiteral("replacements"));
	if (source.isString() && replacements.isUndefined()) {
		proposal = source.toString();
		return {};
	}

	QJsonArray const fragments = replacements.toArray();
	if (!source.isUndefined() || fragments.isEmpty() || fragments.size() > MaxEdits)
		return QStringLiteral("Provide a complete source string or 1 to 100 exact source replacements.");

	struct Span {
		qsizetype start;
		qsizetype end;
		QString text;
	};
	std::vector<Span> spans;
	for (auto const fragment : fragments) {
		QJsonObject const item = fragment.toObject();
		QString const before = item.value(QStringLiteral("before")).toString();
		QJsonValue const after = item.value(QStringLiteral("after"));
		if (before.isEmpty() || !after.isString())
			return QStringLiteral("Each replacement needs nonempty before text and an after string.");
		qsizetype const at = original.indexOf(before);
		if (at < 0 || original.indexOf(before, at + 1) >= 0)
			return QStringLiteral("Each before fragment must occur exactly once in the source snapshot.");
		spans.push_back({at, at + before.size(), after.toString()});
	}
	std::sort(spans.begin(), spans.end(), [](Span const & a, Span const & b) {
		return a.start < b.start;
	});
	qsizetype end = 0;
	for (auto const & span : spans) {
		if (span.start < end)
			return QStringLiteral("Source replacements overlap. Combine overlapping ranges into one replacement.");
		proposal += original.mid(end, span.start - end);
		proposal += span.text;
		end = span.end;
	}
	proposal += original.mid(end);
	return {};
}


void keepUnchangedParagraphIds(Buffer & buffer, Buffer & draft)
{
	// Stable IDs still identify unchanged unique paragraphs after a source
	// transaction, even when insertion or deletion moves them elsewhere.
	QHash<QString, int> ids;
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it) {
		QString const hash = nativeParagraphHash(buffer, *it);
		ids.insert(hash, ids.contains(hash) ? -1 : it->id());
	}
	QHash<QString, std::vector<Paragraph *>> matches;
	for (ParIterator it = draft.par_iterator_begin(); !it.atEnd(); ++it) {
		QString const hash = nativeParagraphHash(draft, *it);
		if (ids.value(hash, -1) >= 0)
			matches[hash].push_back(&*it);
	}
	for (auto it = matches.cbegin(); it != matches.cend(); ++it)
		if (it.value().size() == 1)
			it.value().front()->setId(ids.value(it.key()));
}

QStringList passThroughParagraphs(Buffer & buffer)
{
	QStringList paragraphs;
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it)
		if (it->isPassThru() && it.inset().lyxCode() != ERT_CODE && it.inset().lyxCode() != LISTINGS_CODE)
			paragraphs.append(toqstr(it->asString()));
	return paragraphs;
}


void installSource(GuiView & view, Buffer & buffer, Buffer & draft)
{
	BufferView * const bv = findBufferView(view, buffer);
	CursorData const fallback(doc_iterator_begin(&buffer));
	CursorData const original = bv ? static_cast<CursorData const &>(bv->cursor()) : fallback;
	Undo & undo = buffer.undo();
	undo.finishUndo();
	undo.beginUndoGroup(original);
	undo.recordUndoDocumentReplacement(original);
	buffer.replaceDocumentContents(draft.params(), draft.layoutPos(), draft.paragraphs());
	undo.endUndoGroup(bv ? static_cast<CursorData const &>(bv->cursor()) : fallback);
	undo.finishUndo();
	buffer.updateBuffer();
	buffer.updatePreviews();
	buffer.resetAutosaveTimers();
	buffer.changed(true);
}

bool stageSourceText(Paragraph const & original, Paragraph const & desired, Edit & edit)
{
	auto const before = nativeAnchors(original);
	auto const after = nativeAnchors(desired);
	if (before.size() != after.size())
		return false;
	pos_type begin = 0;
	pos_type next = 0;
	BufferParams const & current = edit.position.buffer()->params();
	BufferParams const & replacement = desired.inInset().buffer().params();
	for (size_t i = 0; i < before.size(); ++i) {
		auto const & a = before[i];
		auto const & b = after[i];
		stageStyledText(original, begin, a.offset, desired, next, b.offset, edit);
		if (i + 1 == before.size())
			return !edit.empty();
		if (a.inset && b.inset) {
			InsetCode const code = a.inset->lyxCode();
			if (code != b.inset->lyxCode()
			    || (code != MATH_HULL_CODE && code != CITE_CODE && code != REF_CODE)
			    || insetState(*a.inset) != insetState(*b.inset))
				return false;
		} else if (a.inset || b.inset || original.getChar(a.offset) != desired.getChar(b.offset)) {
			return false;
		}
		Font const style = desired.getFontSettings(replacement, b.offset);
		if (style != original.getFontSettings(current, a.offset))
			edit.fonts.push_back({a.offset, style});
		begin = a.offset + 1;
		next = b.offset + 1;
	}
	return false;
}

std::vector<Edit> stageSourceEdits(Buffer & live, Buffer const & draft,
	QByteArray const & current, QByteArray const & proposed)
{
	if (live.params().track_changes)
		return {};
	auto const before = sourceParagraphs(current);
	auto const after = sourceParagraphs(proposed);
	if (before.size() != after.size() || before.size() != live.paragraphs().size()
	    || after.size() != draft.paragraphs().size())
		return {};

	std::string_view currentRest(current.constData(), current.size());
	std::string_view proposedRest(proposed.constData(), proposed.size());
	std::vector<Edit> edits;
	DocIterator position = doc_iterator_begin(&live);
	for (size_t i = 0; i < before.size(); ++i) {
		std::string_view const oldSource = before[i];
		std::string_view const newSource = after[i];
		size_t const oldGap = oldSource.data() - currentRest.data();
		size_t const newGap = newSource.data() - proposedRest.data();
		if (currentRest.substr(0, oldGap) != proposedRest.substr(0, newGap))
			return {};
		currentRest.remove_prefix(oldGap + oldSource.size());
		proposedRest.remove_prefix(newGap + newSource.size());
		if (oldSource == newSource)
			continue;

		position.pit() = pit_type(i);
		Paragraph const & original = position.paragraph();
		Paragraph const & desired = draft.paragraphs()[i];
		if (original.isChanged() || desired.isChanged() || original.isPassThru()
		    || paragraphLayoutState(original) != paragraphLayoutState(desired))
			return {};

		Edit edit{position, {}, {}, {}};
		if (!stageSourceText(original, desired, edit))
			return {};

		// Use in-place edits only if they serialize exactly as the native parser's
		// candidate, including formatting and any imported source metadata.
		Paragraph trial(original);
		for (FontEdit const & font : edit.fonts)
			trial.setFont(font.position, font.style);
		for (auto it = edit.replacements.rbegin(); it != edit.replacements.rend(); ++it) {
			if (it->removed)
				trial.eraseChars(it->start, it->start + it->removed, false);
			if (!it->inserted.empty())
				insertReplacement(trial, *it);
		}
		trial.setBeginOfBody();
		std::ostringstream output;
		output.imbue(std::locale::classic());
		depth_type depth = original.getDepth();
		trial.write(output, live.params(), depth);
		std::string const serialized = output.str();
		if (serialized.empty() || std::string_view(serialized).substr(1) != newSource)
			return {};
		edits.push_back(std::move(edit));
	}
	return currentRest == proposedRest ? std::move(edits) : std::vector<Edit>{};
}


QJsonObject editSource(GuiView & view, Buffer & buffer, QJsonObject const & document,
                       QJsonObject const & request, JournalCallback const & begin,
                       JournalCallback const & finish, QString const & restoredBaseline)
{
	QJsonValue const validateOnly = request.value(QStringLiteral("validateOnly"));
	QString const expected = request.value(QStringLiteral("expectedSourceHash")).toString();
	if ((!validateOnly.isUndefined() && !validateOnly.isBool()) || !validHash(expected))
		return errorField(QStringLiteral("Provide the snapshot's lowercase SHA-256 and an optional boolean validateOnly."), document);
	if (buffer.isReadonly())
		return error(QStringLiteral("read_only"), QStringLiteral("This live document is read-only."), document);
	QString original;
	if (!snapshot(buffer, original))
		return error(QStringLiteral("snapshot_failed"), QStringLiteral("Could not capture the current document."), document);
	QString const originalHash = sourceHash(original);
	if (expected != originalHash) {
		QJsonObject result = error(QStringLiteral("source_changed"),
			QStringLiteral("The live document changed. Read a new source snapshot and update the proposal."), document);
		result.insert(QStringLiteral("sourceHash"), originalHash);
		return result;
	}
	auto const targetIsCurrent = [&] {
		return theBufferList().isLoaded(&buffer) && available(buffer) && metadata(buffer) == document;
	};

	QString proposed;
	QString const proposalError = makeSourceProposal(original, request, proposed);
	if (!proposalError.isEmpty())
		return errorField(proposalError, document);
	if (proposed.size() > MaxSourceSize || proposed.toUtf8().size() > MaxSourceSize)
		return errorField(QStringLiteral("The proposed source exceeds 12 MiB."), document);
	QJsonObject result{{QStringLiteral("ok"), true}, {QStringLiteral("applied"), false},
	                   {QStringLiteral("sourceHash"), originalHash}, {QStringLiteral("document"), document},
	                   {QStringLiteral("resultSourceHash"), originalHash},
	                   {QStringLiteral("changes"), QJsonArray()}};
	if (original == proposed)
		return result;

	QJsonObject const syntax = validateSyntax({{QStringLiteral("source"), proposed}});
	if (!syntax.value(QStringLiteral("valid")).toBool()) {
		result = error(QStringLiteral("invalid_source"), QStringLiteral("The proposal is not valid current-format LyX source."), document);
		result.insert(QStringLiteral("diagnostics"), syntax.value(QStringLiteral("diagnostics")));
		return result;
	}
	QString const path = toqstr(buffer.absFileName());
	QString const policyError = checkSourceEdit(original, proposed, path, buffer.isUnnamed(), restoredBaseline);
	if (!policyError.isEmpty())
		return error(QStringLiteral("source_out_of_scope"), policyError, document);

	std::unique_ptr<Buffer> draft;
	QString committed;
	try {
		QString const filename = QStringLiteral(".lyx-live-")
			+ QUuid::createUuid().toString(QUuid::WithoutBraces) + QStringLiteral(".lyx");
		draft = std::make_unique<Buffer>(QDir(toqstr(buffer.filePath())).filePath(filename).toUtf8().toStdString(), false);
		draft->setInternal(true);
		draft->setReviewSnapshot(true);
		draft->setUnnamed(true);
		if (!draft->readString(proposed.toUtf8().toStdString()) || draft->paragraphs().empty())
			return error(QStringLiteral("invalid_source"), QStringLiteral("LyX could not read the proposed document."), document);
		ErrorList const & errors = draft->errorList("Parse");
		if (!errors.empty()) {
			QJsonArray diagnostics;
			for (ErrorItem const & item : errors) {
				diagnostics.append(QJsonObject{{QStringLiteral("code"), QStringLiteral("native_parse_error")},
					{QStringLiteral("message"), toqstr(item.error) + QLatin1Char(' ') + toqstr(item.description)}});
				if (diagnostics.size() == 20)
					break;
			}
			result = error(QStringLiteral("invalid_source"), QStringLiteral("LyX reported errors while reading the proposed document."), document);
			result.insert(QStringLiteral("diagnostics"), diagnostics);
			return result;
		}
		if (!targetIsCurrent())
			return error(QStringLiteral("document_changed"), QStringLiteral("The live document changed while parsing the proposal."), document);
		if (restoredBaseline.isEmpty() && !checkPassThroughEdits(passThroughParagraphs(buffer), passThroughParagraphs(*draft)))
			return error(QStringLiteral("source_out_of_scope"),
				QStringLiteral("A changed raw paragraph uses a command outside the live document editing scope."), document);
		draft->params().shell_escape = buffer.params().shell_escape;
		draft->params().compressed = buffer.params().compressed;
		draft->setFullyLoaded(true);
		draft->updateBuffer();
		if (!snapshot(*draft, committed))
			return error(QStringLiteral("snapshot_failed"), QStringLiteral("Could not serialize the parsed proposal."), document);
	} catch (support::ExceptionMessage const & exception) {
		return error(QStringLiteral("invalid_source"), QString::fromUtf8(exception.what()), document);
	}
	QString const normalizedPolicyError = checkSourceEdit(original, committed, path, buffer.isUnnamed(), restoredBaseline);
	if (!normalizedPolicyError.isEmpty())
		return error(QStringLiteral("source_out_of_scope"), normalizedPolicyError, document);
	if (committed == original)
		return result;

	using live_history::LiveEditingHistory;
	QJsonArray const changes = LiveEditingHistory::sourceChanges(original.toUtf8(), committed.toUtf8());
	result.insert(QStringLiteral("changes"), changes);
	result.insert(QStringLiteral("resultSourceHash"), sourceHash(committed));
	if (validateOnly.toBool())
		return result;
	if (!begin || !finish)
		return error(QStringLiteral("journal_required"), QStringLiteral("A live edit requires a history journal."), document);

	// Detached parsing can display a dialog and let the editor change or close.
	QString preparedFrom;
	if (!targetIsCurrent() || !snapshot(buffer, preparedFrom) || preparedFrom != original)
		return error(QStringLiteral("document_changed"), QStringLiteral("The live document changed while preparing the proposal."), document);
	auto const localEdits = stageSourceEdits(buffer, *draft, original.toUtf8(), committed.toUtf8());
	if (localEdits.empty())
		keepUnchangedParagraphIds(buffer, *draft);
	QJsonObject journal = result;
	journal.insert(QStringLiteral("snapshot"), original);
	journal.insert(QStringLiteral("plannedSnapshot"), committed);
	QString const journalError = begin(journal);
	if (!journalError.isEmpty())
		return error(QStringLiteral("journal_failed"), journalError, document);
	QString current;
	if (!targetIsCurrent()
	    || !snapshot(buffer, current) || current != original)
		return error(QStringLiteral("document_changed"), QStringLiteral("The live document changed while the proposal was being prepared."), document);

	if (localEdits.empty())
		installSource(view, buffer, *draft);
	else
		applyEdits(view, buffer, localEdits);
	result.insert(QStringLiteral("applied"), true);
	result.insert(QStringLiteral("document"), metadata(buffer));
	QString after;
	QString finishError;
	if (snapshot(buffer, after)) {
		if (after != committed)
			result.insert(QStringLiteral("changes"), LiveEditingHistory::sourceChanges(original.toUtf8(), after.toUtf8()));
		result.insert(QStringLiteral("sourceHash"), sourceHash(after));
		result.insert(QStringLiteral("resultSourceHash"), sourceHash(after));
		journal = result;
		journal.insert(QStringLiteral("snapshot"), after);
		finishError = finish(journal);
	} else {
		result.remove(QStringLiteral("sourceHash"));
		finishError = QStringLiteral("Could not capture the committed live document.");
	}
	if (!finishError.isEmpty()) {
		result.insert(QStringLiteral("recoveryRequired"), true);
		result.insert(QStringLiteral("journalError"), finishError);
	}
	return result;
}

} // namespace

QByteArray nativeDocumentSnapshot(Buffer const & buffer)
{
	// Buffer::write performs the same author bookkeeping as Save. Restore it
	// so an inspection has no lasting effect on the live buffer.
	std::vector<bool> used;
	for (Author const & author : buffer.params().authors())
		used.push_back(author.used());
	std::ostringstream native;
	bool const written = buffer.write(native);
	size_t index = 0;
	for (Author const & author : buffer.params().authors())
		author.setUsed(used[index++]);
	return written ? QByteArray::fromStdString(native.str()) : QByteArray();
}

bool matchesSourceHash(Buffer const & buffer, QString const & expected)
{
	if (expected.isEmpty())
		return false;
	QString current;
	return snapshot(buffer, current) && sourceHash(current) == expected;
}

std::string reviewInsetShell(Inset const & inset)
{
	return insetShell(inset);
}

std::string reviewParagraphLayoutState(Paragraph const & paragraph)
{
	return paragraphLayoutState(paragraph);
}

QString paragraphHash(Buffer const & buffer, Paragraph const & paragraph)
{
	std::ostringstream native;
	native.imbue(std::locale::classic());
	writeField(native, paragraphLayoutState(paragraph));
	writeField(native, to_utf8(paragraph.inInset().layoutName()));
	BufferParams const & params = buffer.params();
	Font font = paragraph.getFontSettings(params, 0);
	writeField(native, font.toString(false));
	for (pos_type pos = 0; pos < paragraph.size(); ++pos) {
		Font const & current = paragraph.getFontSettings(params, pos);
		if (font != current) {
			native << 'f';
			writeField(native, current.toString(false));
			font = current;
		}
		Change const & change = paragraph.lookupChange(pos);
		if (change.changed())
			native << 'c' << change.type << ':' << change.author << ':' << change.changetime << ';';
		if (Inset const * inset = paragraph.getInset(pos)) {
			native << 'i';
			writeField(native, insetName(inset->lyxCode()));
			writeField(native, to_utf8(inset->layoutName()));
			writeField(native, insetShell(*inset));
		} else {
			native << 't' << static_cast<unsigned int>(paragraph.getChar(pos)) << ';';
		}
	}
	Change const ending = paragraph.parEndChange();
	if (ending.changed())
		native << 'c' << ending.type << ':' << ending.author << ':' << ending.changetime << ';';
	return digest(native.str());
}

QString nativeParagraphHash(Buffer const & buffer, Paragraph const & paragraph)
{
	std::ostringstream native;
	native.imbue(std::locale::classic());
	depth_type depth = 0;
	paragraph.write(native, buffer.params(), depth, false);
	return digest(native.str());
}

QJsonArray paragraphPath(DocIterator const & position)
{
	QJsonArray path;
	for (size_t level = 0; level < position.depth(); ++level) {
		CursorSlice const & slice = position[level];
		QJsonObject component{{QStringLiteral("cell"), static_cast<int>(slice.idx())},
		                      {QStringLiteral("paragraph"), static_cast<int>(slice.pit())}};
		if (level + 1 < position.depth())
			component.insert(QStringLiteral("inset"), static_cast<int>(slice.pos()));
		path.append(component);
	}
	return path;
}

QJsonArray paragraphRecords(Buffer & buffer)
{
	QString const session = bufferSession(buffer);
	QJsonArray records;
	int index = 0;
	for (ParIterator it = buffer.par_iterator_begin(); !it.atEnd(); ++it, ++index)
		records.append(record(it, index, session, project(it)));
	return records;
}

bool liveDocumentHasActiveNativeEdit(GuiView & view, QString const & id)
{
	Buffer const * const buffer = id.isEmpty() ? nullptr : selectBuffer(view, id);
	return buffer && buffer->undo().activeUndoGroup();
}

QJsonObject documentRequest(GuiView & view, QJsonObject const & request,
                            JournalCallback const & begin, JournalCallback const & finish,
                            QString const & restoredBaseline)
{
	Q_ASSERT(QThread::currentThread() == view.thread());
	if (editing)
		return error(QStringLiteral("busy"), QStringLiteral("A live edit is being applied."));
	QString const op = request.value(QStringLiteral("op")).toString();
	QJsonValue const id = request.value(QStringLiteral("document"));
	if (op == QStringLiteral("documents")) {
		QJsonArray documents;
		Buffer const * current = currentBuffer(view);
		for (Buffer * buffer : theBufferList()) {
			if (!available(*buffer))
				continue;
			QJsonObject info = metadata(*buffer);
			info.insert(QStringLiteral("current"), buffer == current);
			documents.append(info);
		}
		return {{QStringLiteral("ok"), true}, {QStringLiteral("documents"), documents}};
	}
	if ((!id.isUndefined() && (!id.isString() || id.toString().isEmpty())) || op.isEmpty())
		return errorField(QStringLiteral("Specify an operation and, optionally, a live document id."), {});
	Buffer * buffer = selectBuffer(view, id.toString());
	if (!buffer)
		return error(QStringLiteral("document_unavailable"), QStringLiteral("The requested live document is not open."));
	QJsonObject const document = metadata(*buffer);
	if (op == QStringLiteral("document"))
		return {{QStringLiteral("ok"), true}, {QStringLiteral("document"), document}};
	if (op == QStringLiteral("save_document")) {
		QScopedValueRollback<bool> const guard(editing, true);
		return saveDocument(*buffer, document, request);
	}
	if (op == QStringLiteral("snapshot")) {
		QString native;
		if (!snapshot(*buffer, native))
			return error(QStringLiteral("snapshot_failed"), QStringLiteral("Could not serialize the live document."), document);
		return {{QStringLiteral("ok"), true}, {QStringLiteral("document"), document},
		        {QStringLiteral("snapshot"), native}, {QStringLiteral("sourceHash"), sourceHash(native)}};
	}
	if (op == QStringLiteral("read") || op == QStringLiteral("outline"))
		return readParagraphs(*buffer, document, request, op == QStringLiteral("outline"));
	if (op == QStringLiteral("replace_source")) {
		QScopedValueRollback<bool> const guard(editing, true);
		return editSource(view, *buffer, document, request, begin, finish, restoredBaseline);
	}
	if (op == QStringLiteral("validate") || op == QStringLiteral("apply")) {
		bool const apply = op == QStringLiteral("apply");
		QScopedValueRollback<bool> const guard(editing, apply);
		return editParagraphs(view, *buffer, document, request, apply, begin, finish);
	}
	return errorField(QStringLiteral("Unknown live document operation."), document);
}

QJsonObject nativeReviewRequest(GuiView & view, QJsonObject const & request,
                               std::vector<NativeParagraphEdit> const & edits,
                               JournalCallback const & begin, JournalCallback const & finish)
{
	Q_ASSERT(QThread::currentThread() == view.thread());
	if (editing)
		return error(QStringLiteral("busy"), QStringLiteral("A live edit is being applied."));
	QString const id = request.value(QStringLiteral("document")).toString();
	Buffer * buffer = id.isEmpty() ? nullptr : selectBuffer(view, id);
	if (!buffer)
		return error(QStringLiteral("document_unavailable"), QStringLiteral("The requested live document is not open."));
	QJsonObject const document = metadata(*buffer);
	QJsonArray proposals;
	for (NativeParagraphEdit const & edit : edits) {
		if (!edit.baseline || !edit.replacement)
			return errorField(QStringLiteral("A native review edit is missing its baseline or draft paragraph."), document);
		proposals.append(QJsonObject{{QStringLiteral("id"), edit.id},
		                             {QStringLiteral("hash"), edit.hash},
		                             {QStringLiteral("replacement"), QStringLiteral("")}});
	}
	QJsonObject params = request;
	params.insert(QStringLiteral("edits"), proposals);
	QScopedValueRollback<bool> const guard(editing, true);
	return editParagraphs(view, *buffer, document, params, true, begin, finish, &edits);
}

} // namespace live
} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

#include <config.h>

#include "SuperLyxConflictDialog.h"

#include "SuperLyxConflictModel.h"

#include "PdfRenderLimits.h"
#include "qt_helpers.h"

#include <QBuffer>
#include <QColor>
#include <QEvent>
#include <QFontDatabase>
#include <QFrame>
#include <QHBoxLayout>
#include <QImage>
#include <QJsonArray>
#include <QLabel>
#include <QListWidget>
#include <QPainter>
#include <QPlainTextEdit>
#include <QPointer>
#include <QPushButton>
#include <QRegularExpression>
#include <QScreen>
#include <QScrollArea>
#include <QScrollBar>
#include <QSignalBlocker>
#include <QSizePolicy>
#include <QStyle>
#include <QTextBlock>
#include <QTimer>
#include <QToolButton>
#include <QVBoxLayout>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include <QPdfDocument>
#endif

#include <algorithm>
#include <cmath>
#include <utility>
#include <vector>

namespace lyx {
namespace frontend {
namespace {

using namespace superlyx;

QColor blend(QColor from, QColor to, qreal weight)
{
	return QColor::fromRgbF(
		from.redF() + (to.redF() - from.redF()) * weight,
		from.greenF() + (to.greenF() - from.greenF()) * weight,
		from.blueF() + (to.blueF() - from.blueF()) * weight);
}


struct Colors {
	explicit Colors(QWidget const & widget)
	{
		QPalette const palette = widget.palette();
		base = palette.color(QPalette::Base);
		text = palette.color(QPalette::Text);
		bool const dark = base.lightness() < 128;
		surface = blend(base, text, 0.035);
		subtle = blend(base, text, 0.075);
		border = blend(base, text, 0.25);
		muted = blend(text, base, 0.29);
		accent = dark ? QColor("#9aaeff") : QColor("#203db2");
		local = dark ? QColor("#f8a5b4") : QColor("#b73453");
		incoming = dark ? QColor("#a7e3ab") : QColor("#247844");
		pending = dark ? QColor("#ffd176") : QColor("#825810");
	}
	QColor base, text, surface, subtle, border, muted, accent, local, incoming, pending;
};


QString css(QColor color)
{
	return color.name();
}


QLabel * label(QString const & value, QWidget * parent)
{
	auto * result = new QLabel(value, parent);
	result->setTextFormat(Qt::PlainText);
	return result;
}


void emphasis(QLabel * label, int delta = 0)
{
	QFont font = label->font();
	font.setBold(true);
	if (delta)
		font.setPointSizeF(font.pointSizeF() + delta);
	label->setFont(font);
}


struct Span {
	int start;
	int end;
};

struct Snippet {
	QString text;
	int firstLine = 1;
	int start = 0;
	int end = 0;
	bool highlight = false;
	int markedFirstLine = 0;
	int markedLastLine = 0;
};


int offsetForLine(QVector<int> const & starts, int line, int size)
{
	return line > 0 && line <= starts.size() ? starts[line - 1] : size;
}


Snippet snippet(Evidence const & source, Range const * region, bool full = false)
{
	if (!source.textAvailable)
		return {source.description, 1, 0, 0, false};
	if (!region)
		return {source.text, 1, 0, 0, false};
	QVector<int> const & starts = source.lineStarts;
	int const size = static_cast<int>(source.text.size());
	bool const offsets = region->start >= 0 && region->end >= region->start && region->end <= size
		&& (!region->hasText || source.text.mid(region->start, region->end - region->start) == region->text);
	// A supplied but mismatched offset is evidence of a stale or invalid range.
	// Falling back to line numbers would highlight unrelated frozen source text.
	bool const lines = region->start < 0 && region->end < 0
		&& region->firstLine > 0 && region->lastLine <= starts.size();
	if (!offsets && !lines)
		return {full ? source.text : region->text, 1, 0, 0, false};
	int const start = offsets ? region->start : offsetForLine(starts, region->firstLine, size);
	int const end = offsets ? region->end : offsetForLine(starts, region->lastLine + 1, size);
	int const firstLine = static_cast<int>(std::upper_bound(starts.cbegin(), starts.cend(), start)
		- starts.cbegin());
	int const lastLine = std::max(firstLine, static_cast<int>(std::upper_bound(
		starts.cbegin(), starts.cend(), std::max(start, end - 1)) - starts.cbegin()));
	int const first = full ? 1 : std::max(1, firstLine - 1);
	int const begin = offsetForLine(starts, first, size);
	int const finish = full ? size : offsetForLine(starts, lastLine + 2, size);
	return {source.text.mid(begin, finish - begin), first, start - begin, end - begin, true,
		firstLine, lastLine};
}


QString sourceLocation(Snippet const & source)
{
	if (!source.highlight)
		return qt_("No source location available for this item.");
	if (source.start == source.end)
		return qt_("Change point at line %1").arg(source.markedFirstLine);
	return source.markedFirstLine == source.markedLastLine
		? qt_("Line %1").arg(source.markedFirstLine)
		: qt_("Lines %1–%2").arg(source.markedFirstLine).arg(source.markedLastLine);
}


Evidence const & reviewEvidence(ConflictFile const & file, Side side, Review const * item)
{
	if (item && item->fixedPoint && side != Side::Base)
		return side == Side::Local ? file.incoming : file.fixedPoint;
	return evidence(file, side);
}


QString sourceTitle(ConflictFile const & file, Side side, Review const * item)
{
	if (item && item->fixedPoint && side != Side::Base)
		return side == Side::Local ? file.incomingLabel : qt_("Second LyX round-trip TeX");
	return side == Side::Local ? file.localLabel
		: side == Side::Incoming ? file.incomingLabel : file.baseLabel;
}


QVector<Span> tokenize(QString const & text)
{
	static QRegularExpression const token(R"(\s|\\[A-Za-z@]+|\\.|[A-Za-z0-9_]+|[^\s])");
	QVector<Span> result;
	QRegularExpressionMatchIterator matches = token.globalMatch(text);
	while (matches.hasNext()) {
		auto const match = matches.next();
		result.push_back({static_cast<int>(match.capturedStart()), static_cast<int>(match.capturedEnd())});
	}
	return result;
}


QVector<Span> changes(Snippet const & left, Snippet const & right)
{
	if (!left.highlight || !right.highlight)
		return {};
	QString const local = left.text.mid(left.start, left.end - left.start);
	QString const peer = right.text.mid(right.start, right.end - right.start);
	if (local == peer)
		return {};
	QVector<Span> const a = tokenize(local);
	QVector<Span> const b = tokenize(peer);
	auto const equal = [&](int i, int j) {
		return local.mid(a[i].start, a[i].end - a[i].start)
			== peer.mid(b[j].start, b[j].end - b[j].start);
	};
	int const an = static_cast<int>(a.size());
	int const bn = static_cast<int>(b.size());
	QVector<std::pair<int, int>> keep;
	if (static_cast<qint64>(an + 1) * (bn + 1) <= 1000000) {
		std::vector<int> lengths(static_cast<size_t>(an + 1) * (bn + 1));
		auto cell = [&](int i, int j) -> int & { return lengths[i * (bn + 1) + j]; };
		for (int i = an - 1; i >= 0; --i)
			for (int j = bn - 1; j >= 0; --j)
				cell(i, j) = equal(i, j) ? cell(i + 1, j + 1) + 1
					: std::max(cell(i + 1, j), cell(i, j + 1));
		for (int i = 0, j = 0; i < an && j < bn; ) {
			if (equal(i, j)) {
				keep.push_back({i, j});
				++i;
				++j;
			} else if (cell(i + 1, j) >= cell(i, j + 1)) {
				++i;
			} else {
				++j;
			}
		}
	} else {
		int prefix = 0;
		while (prefix < an && prefix < bn && equal(prefix, prefix)) {
			keep.push_back({prefix, prefix});
			++prefix;
		}
		int ai = an, bi = bn;
		while (ai > prefix && bi > prefix && equal(ai - 1, bi - 1)) {
			--ai;
			--bi;
		}
		for (; ai < an; ++ai, ++bi)
			keep.push_back({ai, bi});
	}
	keep.push_back({an, bn});
	QVector<Span> result;
	int i = 0, j = 0;
	for (auto const & pair : keep) {
		if (i < pair.first)
			result.push_back({left.start + a[i].start, left.start + a[pair.first - 1].end});
		else if (j < pair.second) {
			int const at = left.start + (i < an ? a[i].start : static_cast<int>(local.size()));
			result.push_back({at, at});
		}
		i = pair.first + 1;
		j = pair.second + 1;
	}
	return result;
}


class SourcePane final : public QPlainTextEdit {
	class Gutter final : public QWidget {
	public:
		explicit Gutter(SourcePane & pane) : QWidget(&pane), pane_(pane) {}

	private:
		void paintEvent(QPaintEvent *) override { pane_.paintGutter(*this); }
		SourcePane & pane_;
	};

public:
	explicit SourcePane(QWidget * parent)
		: QPlainTextEdit(parent), gutter_(new Gutter(*this)), colors_(*this)
	{
		setReadOnly(true);
		setLineWrapMode(QPlainTextEdit::NoWrap);
		setFrameStyle(QFrame::NoFrame);
		setFont(QFontDatabase::systemFont(QFontDatabase::FixedFont));
		setTabStopDistance(fontMetrics().horizontalAdvance(' ') * 4);
		setMinimumHeight(fontMetrics().height() * 3);
		connect(this, &QPlainTextEdit::updateRequest, this, [this](QRect const &, int) {
			gutter_->update();
		});
	}

	void display(Snippet const & source, QVector<Span> const & changed, QColor tint, bool showNumbers = true,
		bool fitHeight = true)
	{
		firstLine_ = source.firstLine;
		numbered_ = showNumbers;
		anchors_.clear();
		whitespace_.clear();
		anchorColor_ = tint;
		firstMarkedBlock_ = lastMarkedBlock_ = -1;
		setPlainText(source.text);
		QList<QTextEdit::ExtraSelection> highlights;
		if (source.highlight) {
			QTextCursor cursor(document());
			cursor.setPosition(source.start);
			firstMarkedBlock_ = cursor.blockNumber();
			lastMarkedBlock_ = document()->findBlock(std::max(source.start, source.end - 1)).blockNumber();
			if (source.start == source.end)
				anchors_.push_back(source.start);
			for (int line = firstMarkedBlock_; source.start < source.end && line <= lastMarkedBlock_; ++line) {
				QTextEdit::ExtraSelection selection;
				selection.cursor = QTextCursor(document()->findBlockByNumber(line));
				selection.format.setBackground(blend(colors_.base, tint, 0.21));
				selection.format.setProperty(QTextFormat::FullWidthSelection, true);
				highlights.push_back(selection);
			}
		}
		for (Span const & item : changed) {
			if (item.start == item.end) {
				if (anchors_.isEmpty() || anchors_.back() != item.start)
					anchors_.push_back(item.start);
				continue;
			}
			for (int offset = item.start; offset < item.end; ++offset) {
				QChar const character = source.text.at(offset);
				if (character == ' ' || character == '\t' || character == '\n' || character == QChar(0x00a0))
					whitespace_.push_back({offset, character});
			}
			QTextEdit::ExtraSelection selection;
			selection.cursor = QTextCursor(document());
			selection.cursor.setPosition(item.start);
			selection.cursor.setPosition(item.end, QTextCursor::KeepAnchor);
			selection.format.setBackground(blend(colors_.base, tint, 0.43));
			highlights.push_back(selection);
		}
		setExtraSelections(highlights);
		if (fitHeight) {
			int const rows = std::max(3, std::min(9, blockCount()));
			setFixedHeight(rows * fontMetrics().lineSpacing() + 12 + horizontalScrollBar()->sizeHint().height());
		}
		resizeGutter();
	}

	void focusRange(Snippet const & source)
	{
		if (!source.highlight)
			return;
		QTextCursor cursor(document());
		cursor.setPosition(source.start);
		setTextCursor(cursor);
		centerCursor();
	}

protected:
	void resizeEvent(QResizeEvent * event) override
	{
		QPlainTextEdit::resizeEvent(event);
		resizeGutter();
	}

	void paintEvent(QPaintEvent * event) override
	{
		QPlainTextEdit::paintEvent(event);
		QPainter painter(viewport());
		int const visibleStart = cursorForPosition(QPoint(0, 0)).block().position();
		QTextBlock const last = cursorForPosition(QPoint(0, viewport()->height())).block();
		int const visibleEnd = last.position() + last.length();
		auto const firstAnchor = std::lower_bound(anchors_.cbegin(), anchors_.cend(), visibleStart);
		QTextCursor cursor(document());
		for (auto it = firstAnchor; it != anchors_.cend() && *it < visibleEnd; ++it) {
			cursor.setPosition(*it);
			QRect const caret = cursorRect(cursor);
			if (viewport()->rect().intersects(caret))
				painter.fillRect(caret.x(), caret.top(), 2, caret.height(), anchorColor_);
		}
		auto firstWhitespace = std::lower_bound(whitespace_.cbegin(), whitespace_.cend(), visibleStart,
			[](std::pair<int, QChar> const & entry, int offset) { return entry.first < offset; });
		painter.setPen(anchorColor_);
		for (auto it = firstWhitespace; it != whitespace_.cend() && it->first < visibleEnd; ++it) {
			cursor.setPosition(it->first);
			QRect const caret = cursorRect(cursor);
			if (!viewport()->rect().intersects(caret))
				continue;
			QChar const character = it->second;
			QChar const hint(character == '\n' ? 0x21b5 : character == '\t' ? 0x21e5
				: character == QChar(0x00a0) ? 0x237d : 0x00b7);
			painter.drawText(caret.left(), caret.top() + fontMetrics().ascent(), QString(hint));
		}
	}

private:
	void resizeGutter()
	{
		int const width = numbered_
			? fontMetrics().horizontalAdvance(QString::number(firstLine_ + blockCount() - 1)) + 18 : 0;
		setViewportMargins(width, 0, 0, 0);
		QRect const bounds = contentsRect();
		gutter_->setGeometry(bounds.left(), bounds.top(), width, viewport()->height());
		gutter_->setVisible(numbered_);
	}

	void paintGutter(QWidget & widget)
	{
		QPainter painter(&widget);
		painter.fillRect(widget.rect(), colors_.subtle);
		painter.setFont(font());
		QTextBlock block = firstVisibleBlock();
		while (block.isValid()) {
			QRectF pos = blockBoundingGeometry(block).translated(contentOffset());
			if (pos.top() > widget.height())
				break;
			bool const marked = block.blockNumber() >= firstMarkedBlock_ && block.blockNumber() <= lastMarkedBlock_;
			if (marked) {
				painter.fillRect(QRectF(0, pos.top(), widget.width(), pos.height()),
					blend(colors_.subtle, anchorColor_, 0.24));
				painter.fillRect(QRectF(0, pos.top(), 3, pos.height()), anchorColor_);
			}
			painter.setPen(marked ? colors_.text : colors_.muted);
			painter.drawText(QRectF(0, pos.top(), widget.width() - 8, pos.height()),
				Qt::AlignRight | Qt::AlignTop, QString::number(firstLine_ + block.blockNumber()));
			block = block.next();
		}
	}

	Gutter * gutter_;
	Colors colors_;
	QVector<int> anchors_;
	QVector<std::pair<int, QChar>> whitespace_;
	QColor anchorColor_;
	int firstLine_ = 1;
	int firstMarkedBlock_ = -1;
	int lastMarkedBlock_ = -1;
	bool numbered_ = false;
};


class MediaPreview final : public QWidget {
	class PreviewLabel final : public QLabel {
	public:
		explicit PreviewLabel(QWidget * parent) : QLabel(qt_("Loading preview…"), parent)
		{
			setTextFormat(Qt::PlainText);
		}

		void displayMessage(QString const & message)
		{
			image_ = QImage();
			setText(message);
		}

		void displayImage(QImage image, QSize logical)
		{
			if (image_.isNull())
				clear();
			image_ = std::move(image);
			logical_ = logical;
			updateGeometry();
			update();
		}

		QSize sizeHint() const override
		{
			return image_.isNull() ? QLabel::sizeHint() : logical_.expandedTo(minimumSize());
		}

		QSize minimumSizeHint() const override
		{
			return image_.isNull() ? QLabel::minimumSizeHint() : sizeHint();
		}

	private:
		void paintEvent(QPaintEvent * event) override
		{
			if (image_.isNull()) {
				QLabel::paintEvent(event);
				return;
			}
			QPainter painter(this);
			painter.setRenderHint(QPainter::SmoothPixmapTransform);
			// Draw directly so a capped image still fills its logical rectangle.
			QRectF target{QPointF(), QSizeF(logical_)};
			target.moveCenter(QRectF(contentsRect()).center());
			painter.drawImage(target, image_, QRectF(image_.rect()));
		}

		QImage image_;
		QSize logical_;
	};

public:
	explicit MediaPreview(QWidget * parent) : QWidget(parent)
	{
		auto * layout = new QVBoxLayout(this);
		layout->setContentsMargins(0, 0, 0, 0);
		view_ = new PreviewLabel(this);
		view_->setAlignment(Qt::AlignCenter);
		view_->setWordWrap(true);
		view_->setMinimumHeight(120);
		view_->setSizePolicy(QSizePolicy::Ignored, QSizePolicy::Minimum);
		layout->addWidget(view_);
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
		controls_ = new QWidget(this);
		auto * buttons = new QHBoxLayout(controls_);
		buttons->setContentsMargins(0, 0, 0, 0);
		prev_ = new QPushButton(qt_("Previous page"), controls_);
		next_ = new QPushButton(qt_("Next page"), controls_);
		pageStatus_ = label({}, controls_);
		buttons->addWidget(prev_);
		buttons->addWidget(pageStatus_);
		buttons->addWidget(next_);
		buttons->addStretch();
		layout->addWidget(controls_);
		controls_->hide();
		connect(prev_, &QPushButton::clicked, this, [this] { --page_; updatePdf(); });
		connect(next_, &QPushButton::clicked, this, [this] { ++page_; updatePdf(); });
#endif
	}

	void load(QByteArray const & bytes, QString const & error, bool pdf)
	{
		if (!error.isEmpty()) {
			view_->displayMessage(error);
			return;
		}
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
		if (pdf) {
			buffer_ = new QBuffer(this);
			buffer_->setData(bytes);
			buffer_->open(QIODevice::ReadOnly);
			document_ = new QPdfDocument(this);
			connect(document_, &QPdfDocument::statusChanged, this, [this](QPdfDocument::Status status) {
				if (status == QPdfDocument::Status::Ready)
					updatePdf();
				else if (status == QPdfDocument::Status::Error)
					view_->displayMessage(qt_("PDF preview could not be loaded."));
			});
			document_->load(buffer_);
			return;
		}
#else
		Q_UNUSED(pdf)
#endif
		image_.loadFromData(bytes);
		renderedSize_ = QSize();
		if (image_.isNull())
			view_->displayMessage(qt_("Preview could not be loaded."));
		else
			updateImage();
	}

protected:
	bool event(QEvent * event) override
	{
		bool const handled = QWidget::event(event);
		switch (event->type()) {
		case QEvent::ScreenChangeInternal:
#if QT_VERSION >= QT_VERSION_CHECK(6, 6, 0)
		case QEvent::DevicePixelRatioChange:
#endif
			updateImage();
			break;
		default:
			break;
		}
		return handled;
	}

	void resizeEvent(QResizeEvent * event) override
	{
		QWidget::resizeEvent(event);
		updateImage();
	}

private:
	void updateImage()
	{
		QSizeF sourceSize = image_.size();
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
		if (document_ && document_->status() == QPdfDocument::Status::Ready)
			sourceSize = document_->pagePointSize(page_);
#endif
		if (sourceSize.isEmpty())
			return;

		QSize const logical = sourceSize.scaled(std::max(120, width() - 8), 290,
			Qt::KeepAspectRatio).toSize().expandedTo(QSize(1, 1));
		qreal const dpr = view_->devicePixelRatioF();
		QSize const pixels = boundedPdfRasterSize(QSizeF(
			std::ceil(logical.width() * dpr), std::ceil(logical.height() * dpr)));
		if (pixels.isEmpty())
			return;

		if (pixels == renderedSize_ && logical == renderedLogical_)
			return;

		QImage rendered;
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
		if (document_)
			rendered = document_->render(page_, pixels);
		else
#endif
			rendered = image_.scaled(pixels, Qt::IgnoreAspectRatio, Qt::SmoothTransformation);
		if (rendered.isNull())
			return;

		renderedSize_ = pixels;
		renderedLogical_ = logical;
		view_->displayImage(std::move(rendered), logical);
	}

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
	void updatePdf()
	{
		int const count = document_->pageCount();
		if (!count)
			return;
		page_ = std::max(0, std::min(page_, count - 1));
		renderedSize_ = QSize();
		updateImage();
		controls_->setVisible(count > 1);
		prev_->setEnabled(page_ > 0);
		next_->setEnabled(page_ + 1 < count);
		pageStatus_->setText(qt_("%1 / %2").arg(page_ + 1).arg(count));
	}

	QPdfDocument * document_ = nullptr;
	QBuffer * buffer_ = nullptr;
	QWidget * controls_ = nullptr;
	QPushButton * prev_ = nullptr;
	QPushButton * next_ = nullptr;
	QLabel * pageStatus_ = nullptr;
	int page_ = 0;
#endif
	QImage image_;
	QSize renderedSize_;
	QSize renderedLogical_;
	PreviewLabel * view_ = nullptr;
};


struct Card {
	int review = -1;
	QFrame * frame = nullptr;
	QLabel * state = nullptr;
	QWidget * base = nullptr;
	QWidget * editBox = nullptr;
	QPlainTextEdit * editor = nullptr;
	QPushButton * left = nullptr;
	QPushButton * right = nullptr;
	QPushButton * remove = nullptr;
	QPushButton * edit = nullptr;
};

} // namespace


class SuperLyxConflictDialog::Impl {
public:
	Impl(SuperLyxConflictDialog & dialog, QJsonObject const & payload, QJsonObject const & metadata,
		MediaLoader mediaLoader);

	QJsonObject submission() const { return model_.submission(); }

private:
	QFrame * surface(QWidget * parent) const;
	void buildFile(int index);
	void buildCard(QVBoxLayout & stack, int index);
	void updateStatus();
	void updatePreview();
	void showFullSources();
	void showUpdatePreview();
	void showConversionView(bool diagnostics, int row = 0);
	void move(int delta);
	void focusCard(int index);
	void select(int index, Choice choice, QString const & text = {});
	void beginEdit(int index);
	void endEdit(int index, bool save);

	ConflictFile & file() { return model_.files[fileIndex_]; }
	bool showingDiagnostics() const { return diagnosticList_ && diagnosticsActive_ && fileIndex_ == 0; }
	QVector<Review> & reviewItems() { return showingDiagnostics() ? file().conversionDiagnostics : file().reviews; }
	Review * review(int index) { return index < 0 ? nullptr : &reviewItems()[index]; }
	Choice decision(int index) { return index < 0 ? file().choice : reviewItems()[index].choice; }
	QWidget * sidePane(QWidget * parent, Side side, Review const * review, QPushButton ** button);
	QWidget * sourceBody(QWidget * parent, Side side, Review const * review, QLabel * location);

	SuperLyxConflictDialog & dialog_;
	ConflictModel model_;
	Colors colors_;
	MediaLoader mediaLoader_;
	QListWidget * files_ = nullptr;
	QListWidget * diagnosticList_ = nullptr;
	QPushButton * sourceChoices_ = nullptr;
	QLabel * badge_ = nullptr;
	QLabel * path_ = nullptr;
	QLabel * remaining_ = nullptr;
	QLabel * previewCount_ = nullptr;
	QPushButton * previous_ = nullptr;
	QPushButton * next_ = nullptr;
	QPushButton * proceed_ = nullptr;
	QPushButton * baseline_ = nullptr;
	QPushButton * fullSources_ = nullptr;
	QToolButton * previewToggle_ = nullptr;
	QWidget * previewBand_ = nullptr;
	SourcePane * preview_ = nullptr;
	QScrollArea * scroll_ = nullptr;
	QVector<Card> cards_;
	int fileIndex_ = -1;
	int cardIndex_ = 0;
	bool diagnosticsActive_ = false;
};


SuperLyxConflictDialog::Impl::Impl(SuperLyxConflictDialog & dialog, QJsonObject const & payload,
	QJsonObject const & metadata, MediaLoader mediaLoader)
	: dialog_(dialog), model_(payload, metadata), colors_(dialog), mediaLoader_(std::move(mediaLoader))
{
	QString const title = model_.candidateReview ? qt_("Review LyX conversion")
		: metadata.value("kind").toString("authority") == "authority"
			? qt_("Resolve Overleaf conflicts") : qt_("Resolve project conflicts");
	dialog_.setWindowTitle(qt_("%1 — SuperLyX").arg(title));
	dialog_.setWindowFlags(dialog_.windowFlags() | Qt::WindowMaximizeButtonHint);
	dialog_.setMinimumSize(690, 460);
	QSize const available = dialog_.screen()->availableGeometry().size();
	dialog_.resize(std::min(1220, available.width() - 80), std::min(810, available.height() - 70));
	dialog_.setStyleSheet(QStringLiteral(
		"QDialog { background: %1; }"
		"QFrame#conflictSurface { background: %2; border: 1px solid %3; border-radius: 6px; }"
		"QWidget#conflictHeader { background: %1; }"
		"QWidget#conflictBand { background: %4; }"
		"QPushButton[conflictChoice='true'] { border: 1px solid %5; color: %5;"
		" border-radius: 4px; padding: 5px 10px; background: %2; }"
		"QPushButton[conflictChoice='true']:hover { background: %6; }"
		"QPushButton[conflictChoice='true']:checked, QPushButton#conflictProceed:enabled {"
		" border: 1px solid %5; border-radius: 4px; background: %5; color: %2; padding: 5px 10px; }"
		"QPushButton[conflictChoice='true']:disabled { border-color: %3; color: %7; }"
		"QPushButton[conflictChoice='true']:focus, QPushButton#conflictProceed:focus {"
		" border: 2px solid %5; padding: 4px 9px; }"
		"QPushButton[conflictChoice='true']:checked:focus, QPushButton#conflictProceed:enabled:focus {"
		" border: 2px solid %2; padding: 4px 9px; }"
		"QListWidget { border: 0; background: %1; outline: 0; }"
		"QListWidget::item { padding: 6px 8px; }"
		"QListWidget::item:selected { background: %6; color: %5; }")
		.arg(css(colors_.surface), css(colors_.base), css(colors_.border), css(colors_.subtle),
			css(colors_.accent), css(blend(colors_.base, colors_.accent, 0.14)), css(colors_.muted)));

	auto * window = new QVBoxLayout(&dialog_);
	window->setContentsMargins(0, 0, 0, 0);
	window->setSpacing(0);
	auto * header = new QWidget(&dialog_);
	header->setObjectName("conflictHeader");
	auto * top = new QHBoxLayout(header);
	top->setContentsMargins(20, 14, 20, 14);
	auto * heading = new QVBoxLayout;
	heading->setSpacing(3);
	auto * headline = label(title, header);
	emphasis(headline, 7);
	heading->addWidget(headline);
	QStringList context;
	QString const project = metadata.value("projectName").toString();
	QString const branch = metadata.value("branch").toString();
	QString const direction = metadata.value("direction").toString();
	if (!project.isEmpty())
		context << project;
	if (!branch.isEmpty())
		context << branch;
	if (direction == "pull")
		context << qt_("Overleaf → LyX");
	else if (direction == "push")
		context << qt_("LyX → Overleaf");
	else if (direction == "bidirectional")
		context << qt_("LyX ↔ Overleaf");
	if (!context.isEmpty()) {
		auto * caption = label(context.join(QStringLiteral("  /  ")), header);
		caption->setStyleSheet(QStringLiteral("color: %1").arg(css(colors_.muted)));
		heading->addWidget(caption);
	}
	top->addLayout(heading, 1);
	badge_ = label({}, header);
	badge_->setObjectName("conflictUnresolved");
	badge_->setSizePolicy(QSizePolicy::Minimum, QSizePolicy::Fixed);
	emphasis(badge_);
	badge_->setStyleSheet(QStringLiteral("color: %1; border: 1px solid %1; border-radius: 4px; padding: 5px 10px;")
		.arg(css(colors_.accent)));
	top->addWidget(badge_, 0, Qt::AlignVCenter);
	window->addWidget(header);

	if (!model_.blocker.isEmpty() || model_.revalidationOnly) {
		auto * stale = label(!model_.blocker.isEmpty() ? model_.blocker
			: qt_("Choose the TeX to keep, then revalidate it. SuperLyX will check the conversion again before updating files."),
			&dialog_);
		stale->setWordWrap(true);
		stale->setContentsMargins(20, 9, 20, 9);
		stale->setStyleSheet(QStringLiteral("color: %1; background: %2;")
			.arg(css(colors_.pending), css(blend(colors_.base, colors_.pending, 0.08))));
		window->addWidget(stale);
	}

	auto * body = new QWidget(&dialog_);
	auto * columns = new QHBoxLayout(body);
	columns->setContentsMargins(0, 0, 0, 0);
	columns->setSpacing(0);
	auto * sidebar = new QWidget(body);
	sidebar->setMinimumWidth(165);
	sidebar->setMaximumWidth(245);
	auto * navigation = new QVBoxLayout(sidebar);
	navigation->setContentsMargins(12, 12, 10, 10);
	auto * fileHeading = label(model_.candidateReview ? qt_("Review files")
		: qt_("Conflicted files"), sidebar);
	emphasis(fileHeading, 2);
	navigation->addWidget(fileHeading);
	files_ = new QListWidget(sidebar);
	files_->setObjectName("conflictFileList");
	files_->setAccessibleName(fileHeading->text());
	files_->setTextElideMode(Qt::ElideMiddle);
	files_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
	for (ConflictFile const & file : model_.files) {
		auto * item = new QListWidgetItem(dialog_.style()->standardIcon(QStyle::SP_FileIcon), file.path, files_);
		item->setToolTip(file.path);
	}
	navigation->addWidget(files_, 1);
	if (model_.candidateReview && !model_.files.isEmpty()) {
		auto const & items = model_.files.front().conversionDiagnostics;
		if (!items.isEmpty()) {
			files_->setMaximumHeight(files_->fontMetrics().lineSpacing() * 6);
			diagnosticsActive_ = !model_.blocker.isEmpty();
			if (!model_.files.front().reviews.isEmpty()) {
				sourceChoices_ = new QPushButton(model_.blocker.isEmpty() ? qt_("Choose TeX versions")
					: qt_("Compare TeX versions"), sidebar);
				sourceChoices_->setObjectName("conflictSourceChoices");
				sourceChoices_->setAutoDefault(false);
				sourceChoices_->setCheckable(true);
				navigation->addWidget(sourceChoices_);
				QObject::connect(sourceChoices_, &QPushButton::clicked, &dialog_, [this] {
					showConversionView(false);
				});
			}
			auto * title = label(qt_("Conversion findings"), sidebar);
			emphasis(title, 2);
			navigation->addWidget(title);
			diagnosticList_ = new QListWidget(sidebar);
			diagnosticList_->setObjectName("conflictDiagnosticList");
			diagnosticList_->setAccessibleName(title->text());
			diagnosticList_->setWordWrap(true);
			diagnosticList_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
			for (int i = 0; i < items.size(); ++i) {
				Review const & item = items[i];
				auto * entry = new QListWidgetItem(QStringLiteral("%1. %2").arg(i + 1)
					.arg(item.label.isEmpty() ? qt_("Diagnostic") : item.label), diagnosticList_);
				entry->setToolTip(item.reason);
			}
			navigation->addWidget(diagnosticList_, 2);
			QObject::connect(diagnosticList_, &QListWidget::currentRowChanged, &dialog_, [this](int row) {
				if (row >= 0)
					showConversionView(true, row);
			});
		}
	}
	if (!model_.diagnostics.isEmpty()) {
		auto * diagnostics = new QPushButton(qt_("Conversion diagnostics"), sidebar);
		navigation->addWidget(diagnostics);
		QObject::connect(diagnostics, &QPushButton::clicked, &dialog_, [this] {
			QDialog view(&dialog_);
			view.setWindowTitle(qt_("Conversion diagnostics"));
			auto * layout = new QVBoxLayout(&view);
			auto * text = new QPlainTextEdit(model_.diagnostics.join(QStringLiteral("\n\n")), &view);
			text->setReadOnly(true);
			layout->addWidget(text);
			auto * close = new QPushButton(qt_("Close"), &view);
			layout->addWidget(close, 0, Qt::AlignRight);
			QObject::connect(close, &QPushButton::clicked, &view, &QDialog::accept);
			view.resize(680, 460);
			view.exec();
		});
	}
	if (!model_.updatePreview.isEmpty()) {
		auto * preview = new QPushButton(qt_("Compare update stages"), sidebar);
		navigation->addWidget(preview);
		QObject::connect(preview, &QPushButton::clicked, &dialog_, [this] { showUpdatePreview(); });
	}
	columns->addWidget(sidebar);
	auto * divider = new QFrame(body);
	divider->setFixedWidth(1);
	divider->setStyleSheet(QStringLiteral("background: %1;").arg(css(colors_.border)));
	columns->addWidget(divider);

	auto * reviewArea = new QWidget(body);
	auto * comparison = new QVBoxLayout(reviewArea);
	comparison->setContentsMargins(0, 0, 0, 0);
	comparison->setSpacing(0);
	auto * toolbar = new QWidget(reviewArea);
	auto * tools = new QHBoxLayout(toolbar);
	tools->setContentsMargins(14, 8, 14, 8);
	path_ = label({}, toolbar);
	path_->setTextInteractionFlags(Qt::TextSelectableByMouse);
	path_->setSizePolicy(QSizePolicy::Ignored, QSizePolicy::Preferred);
	emphasis(path_, 3);
	tools->addWidget(path_, 1);
	fullSources_ = new QPushButton(qt_("Full sources"), toolbar);
	baseline_ = new QPushButton(qt_("Show baseline"), toolbar);
	baseline_->setCheckable(true);
	previous_ = new QPushButton(qt_("Previous"), toolbar);
	next_ = new QPushButton(qt_("Next"), toolbar);
	tools->addWidget(fullSources_);
	tools->addWidget(baseline_);
	tools->addWidget(previous_);
	tools->addWidget(next_);
	comparison->addWidget(toolbar);

	scroll_ = new QScrollArea(reviewArea);
	scroll_->setWidgetResizable(true);
	scroll_->setFrameStyle(QFrame::NoFrame);
	scroll_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
	comparison->addWidget(scroll_, 1);

	previewBand_ = new QWidget(reviewArea);
	auto * previewLayout = new QVBoxLayout(previewBand_);
	previewLayout->setContentsMargins(13, 0, 13, 12);
	previewLayout->setSpacing(0);
	auto * previewFrame = surface(previewBand_);
	auto * previewBox = new QVBoxLayout(previewFrame);
	previewBox->setContentsMargins(0, 0, 0, 0);
	previewBox->setSpacing(0);
	auto * previewTools = new QWidget(previewFrame);
	previewTools->setObjectName("conflictBand");
	auto * previewRow = new QHBoxLayout(previewTools);
	previewRow->setContentsMargins(10, 2, 10, 2);
	previewToggle_ = new QToolButton(previewTools);
	previewToggle_->setText(qt_("Resolved preview"));
	previewToggle_->setCheckable(true);
	previewToggle_->setChecked(true);
	previewToggle_->setAutoRaise(true);
	previewToggle_->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
	previewToggle_->setArrowType(Qt::DownArrow);
	previewRow->addWidget(previewToggle_);
	previewRow->addStretch();
	previewCount_ = label({}, previewTools);
	previewRow->addWidget(previewCount_);
	previewBox->addWidget(previewTools);
	preview_ = new SourcePane(previewFrame);
	preview_->setObjectName("conflictMergedPreview");
	preview_->setFixedHeight(98);
	previewBox->addWidget(preview_);
	previewLayout->addWidget(previewFrame);
	comparison->addWidget(previewBand_);
	columns->addWidget(reviewArea, 1);
	window->addWidget(body, 1);

	auto * footer = new QWidget(&dialog_);
	footer->setObjectName("conflictBand");
	auto * controls = new QHBoxLayout(footer);
	controls->setContentsMargins(16, 10, 16, 10);
	remaining_ = label({}, footer);
	emphasis(remaining_);
	controls->addWidget(remaining_, 1);
	auto * cancel = new QPushButton(qt_("Cancel"), footer);
	QString proceedText = qt_("Continue sync");
	if (model_.candidateReview)
		proceedText = model_.revalidationOnly ? qt_("Revalidate reviewed TeX")
			: !model_.syncNormalization ? qt_("Continue review")
			: direction == "bidirectional" ? qt_("Apply and continue sync") : qt_("Apply and update LyX");
	proceed_ = new QPushButton(proceedText, footer);
	proceed_->setObjectName("conflictProceed");
	cancel->setAutoDefault(false);
	proceed_->setAutoDefault(false);
	controls->addWidget(cancel);
	controls->addWidget(proceed_);
	window->addWidget(footer);

	QObject::connect(files_, &QListWidget::currentRowChanged, &dialog_, [this](int row) {
		if (model_.blocker.isEmpty())
			diagnosticsActive_ = false;
		buildFile(row);
	});
	QObject::connect(files_, &QListWidget::itemClicked, &dialog_, [this](QListWidgetItem * item) {
		if (sourceChoices_ && showingDiagnostics() && files_->row(item) == 0)
			showConversionView(false);
	});
	QObject::connect(previous_, &QPushButton::clicked, &dialog_, [this] { move(-1); });
	QObject::connect(next_, &QPushButton::clicked, &dialog_, [this] { move(1); });
	QObject::connect(fullSources_, &QPushButton::clicked, &dialog_, [this] { showFullSources(); });
	QObject::connect(baseline_, &QPushButton::toggled, &dialog_, [this](bool visible) {
		baseline_->setText(visible ? qt_("Hide baseline") : qt_("Show baseline"));
		for (Card & card : cards_)
			if (card.base)
				card.base->setVisible(visible);
	});
	QObject::connect(previewToggle_, &QToolButton::toggled, &dialog_, [this](bool visible) {
		preview_->setVisible(visible);
		previewToggle_->setArrowType(visible ? Qt::DownArrow : Qt::RightArrow);
	});
	QObject::connect(cancel, &QPushButton::clicked, &dialog_, &QDialog::reject);
	QObject::connect(proceed_, &QPushButton::clicked, &dialog_, [this] {
		if (model_.ready() && proceed_->isEnabled())
			dialog_.accept();
	});
	if (!model_.files.isEmpty()) {
		int initial = 0;
		while (initial + 1 < model_.files.size() && !model_.pending(model_.files[initial]))
			++initial;
		files_->setCurrentRow(model_.blocker.isEmpty() && model_.pending() ? initial : 0);
	} else {
		buildFile(-1);
	}
}

QFrame * SuperLyxConflictDialog::Impl::surface(QWidget * parent) const
{
	auto * frame = new QFrame(parent);
	frame->setObjectName("conflictSurface");
	return frame;
}


void SuperLyxConflictDialog::Impl::buildFile(int index)
{
	cards_.clear();
	fileIndex_ = index;
	cardIndex_ = 0;
	auto * page = new QWidget(scroll_);
	auto * stack = new QVBoxLayout(page);
	stack->setContentsMargins(13, 7, 13, 12);
	stack->setSpacing(10);
	if (index >= 0) {
		path_->setText(file().path);
		path_->setToolTip(file().path);
		baseline_->setEnabled(file().base.available);
		fullSources_->setEnabled(file().local.textAvailable || file().incoming.textAvailable
			|| file().fixedPoint.textAvailable);
		if (file().semanticUnits || showingDiagnostics()) {
			for (int review = 0; review < reviewItems().size(); ++review)
				buildCard(*stack, review);
		} else {
			buildCard(*stack, -1);
		}
	} else {
		path_->clear();
		baseline_->setEnabled(false);
		fullSources_->setEnabled(false);
	}
	stack->addStretch();
	scroll_->setWidget(page);
	if (cards_.isEmpty())
		updateStatus();
	else {
		int initial = 0;
		if (model_.blocker.isEmpty() && model_.pending(file()))
			while (initial + 1 < cards_.size() && decision(cards_[initial].review) != Choice::Unresolved)
				++initial;
		focusCard(initial);
	}
	updatePreview();
}


QWidget * SuperLyxConflictDialog::Impl::sourceBody(QWidget * parent, Side side, Review const * item,
	QLabel * location)
{
	Evidence const & value = reviewEvidence(file(), side, item);
	QString const suffix = file().path.section('.', -1).toLower();
	static QStringList const media = {"png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"};
	if (value.previewable && !value.textAvailable && media.contains(suffix) && mediaLoader_) {
		auto * loading = new MediaPreview(parent);
		QPointer<MediaPreview> safe(loading);
		mediaLoader_(file().path, model_.evidenceSide(side),
			[safe, suffix](QByteArray const & bytes, QString const & error) {
				if (safe)
					safe->load(bytes, error, suffix == "pdf");
			});
		return loading;
	}
	auto * pane = new SourcePane(parent);
	pane->setAccessibleName(sourceTitle(file(), side, item));
	Side const other = side == Side::Local ? Side::Incoming : Side::Local;
	Snippet const left = snippet(value, item ? &range(*item, side) : nullptr);
	Snippet const right = snippet(reviewEvidence(file(), other, item), item ? &range(*item, other) : nullptr);
	if (location)
		location->setText(sourceLocation(left));
	pane->display(left, changes(left, right), side == Side::Local ? colors_.local
		: side == Side::Incoming ? colors_.incoming : colors_.accent, value.textAvailable && (!item || left.highlight));
	if (left.highlight)
		QTimer::singleShot(0, pane, [pane, left] { pane->focusRange(left); });
	return pane;
}


QWidget * SuperLyxConflictDialog::Impl::sidePane(QWidget * parent, Side side, Review const * item, QPushButton ** button)
{
	auto * panel = new QWidget(parent);
	auto * layout = new QVBoxLayout(panel);
	layout->setContentsMargins(10, 7, 10, 8);
	layout->setSpacing(6);
	auto * toolbar = new QHBoxLayout;
	QString const title = sourceTitle(file(), side, item);
	auto * heading = label(title, panel);
	emphasis(heading);
	heading->setWordWrap(true);
	toolbar->addWidget(heading, 1);
	if (button) {
		QString const action = file().canonical ? qt_("Accept change")
			: !evidence(file(), side).available ? qt_("Use deletion")
			: model_.candidateReview && !file().resource
				? side == Side::Incoming ? qt_("Use round-trip TeX")
					: model_.syncNormalization ? qt_("Keep merged TeX") : qt_("Keep original TeX")
			: title == qt_("Local") ? qt_("Use local")
			: title == qt_("Overleaf") ? qt_("Use Overleaf") : qt_("Use this version");
		*button = new QPushButton(action, panel);
		(*button)->setProperty("conflictChoice", true);
		(*button)->setAccessibleName(qt_("Use %1").arg(title));
		(*button)->setCheckable(true);
		(*button)->setAutoDefault(false);
		toolbar->addWidget(*button);
	}
	layout->addLayout(toolbar);
	QLabel * location = nullptr;
	if (item) {
		location = label({}, panel);
		location->setStyleSheet(QStringLiteral("color: %1;").arg(css(colors_.muted)));
		location->setWordWrap(true);
		layout->addWidget(location);
	}
	layout->addWidget(sourceBody(panel, side, item, location));
	layout->addStretch();
	return panel;
}


void SuperLyxConflictDialog::Impl::buildCard(QVBoxLayout & stack, int reviewIndex)
{
	Card card;
	card.review = reviewIndex;
	Review const * item = review(reviewIndex);
	int const index = static_cast<int>(cards_.size());
	card.frame = surface(stack.parentWidget());
	auto * layout = new QVBoxLayout(card.frame);
	layout->setContentsMargins(1, 1, 1, 1);
	layout->setSpacing(0);
	auto * banner = new QWidget(card.frame);
	banner->setObjectName("conflictBand");
	auto * header = new QHBoxLayout(banner);
	header->setContentsMargins(10, 5, 10, 5);
	QString title = item
		? qt_("%1 %2 of %3").arg(showingDiagnostics() ? qt_("Diagnostic")
			: model_.candidateReview ? qt_("Difference") : qt_("Conflict"))
			.arg(reviewIndex + 1).arg(reviewItems().size())
		: file().autoMerged ? qt_("Automatically merged")
		: file().decisionRequired ? qt_("File decision") : qt_("Conversion evidence");
	if (item && item->fixedPoint)
		title += QStringLiteral("  ·  ") + qt_("Repeat conversion");
	auto * heading = label(title, banner);
	emphasis(heading, 1);
	header->addWidget(heading);
	header->addStretch();
	card.state = label({}, banner);
	emphasis(card.state);
	header->addWidget(card.state);
	if (item) {
		QStringList description;
		if (!item->label.isEmpty())
			description << item->label;
		if (!item->risk.isEmpty())
			description << item->risk;
		if (!item->reason.isEmpty())
			description << item->reason;
		QString const detail = description.join(QStringLiteral("\n"));
		heading->setToolTip(detail);
		heading->setAccessibleDescription(detail);
		card.state->setToolTip(detail);
	}
	layout->addWidget(banner);
	if (item) {
		if (!item->label.isEmpty()) {
			auto * details = label(item->label, card.frame);
			details->setWordWrap(true);
			details->setContentsMargins(10, 5, 10, 0);
			emphasis(details);
			layout->addWidget(details);
		}
		if (!item->reason.isEmpty() && item->reason != item->label) {
			auto * reason = label(item->reason, card.frame);
			reason->setWordWrap(true);
			reason->setTextInteractionFlags(Qt::TextSelectableByMouse);
			reason->setContentsMargins(10, 3, 10, 0);
			layout->addWidget(reason);
		}
	}
	auto * comparison = new QWidget(card.frame);
	auto * panels = new QHBoxLayout(comparison);
	panels->setContentsMargins(0, 0, 0, 0);
	panels->setSpacing(0);
	bool const actionable = file().decisionRequired && model_.blocker.isEmpty() && !showingDiagnostics();
	panels->addWidget(sidePane(comparison, Side::Local, item,
		actionable && file().canChooseLocal ? &card.left : nullptr), 1);
	auto * middle = new QFrame(comparison);
	middle->setFixedWidth(1);
	middle->setStyleSheet(QStringLiteral("background: %1;").arg(css(colors_.border)));
	panels->addWidget(middle);
	panels->addWidget(sidePane(comparison, Side::Incoming, item,
		actionable && file().canChooseIncoming ? &card.right : nullptr), 1);
	layout->addWidget(comparison);
	if (file().base.available && (!item || item->base.firstLine || item->base.start >= 0 || index == 0)) {
		card.base = sidePane(card.frame, Side::Base, item, nullptr);
		card.base->setVisible(baseline_->isChecked());
		layout->addWidget(card.base);
	}
	if (card.left)
		QObject::connect(card.left, &QPushButton::clicked, &dialog_, [this, index] { select(index, Choice::Local); });
	if (card.right)
		QObject::connect(card.right, &QPushButton::clicked, &dialog_, [this, index] { select(index, Choice::Incoming); });

	if (actionable && (file().canEdit || file().canRemove)) {
		auto * actions = new QWidget(card.frame);
		auto * row = new QHBoxLayout(actions);
		row->setContentsMargins(10, 0, 10, 7);
		row->addStretch();
		if (file().canRemove) {
			card.remove = new QPushButton(qt_("Delete file"), actions);
			card.remove->setCheckable(true);
			card.remove->setAutoDefault(false);
			row->addWidget(card.remove);
			QObject::connect(card.remove, &QPushButton::clicked, &dialog_, [this, index] { select(index, Choice::Remove); });
		}
		if (file().canEdit) {
			card.edit = new QPushButton(qt_("Edit result…"), actions);
			card.edit->setCheckable(true);
			card.edit->setAutoDefault(false);
			row->addWidget(card.edit);
			QObject::connect(card.edit, &QPushButton::clicked, &dialog_, [this, index] { beginEdit(index); });
		}
		layout->addWidget(actions);
	}
	stack.addWidget(card.frame);
	cards_.push_back(card);
}


void SuperLyxConflictDialog::Impl::select(int index, Choice choice, QString const & text)
{
	Card & card = cards_[index];
	cardIndex_ = index;
	if (card.editBox)
		endEdit(index, false);
	if (Review * item = review(card.review)) {
		item->choice = choice;
		item->manual = text;
		item->defaulted = false;
	} else {
		file().choice = choice;
		file().manual = text;
	}
	updateStatus();
	updatePreview();
}


void SuperLyxConflictDialog::Impl::beginEdit(int index)
{
	cardIndex_ = index;
	Card & card = cards_[index];
	if (card.editBox) {
		card.editor->setFocus();
		return;
	}
	card.editBox = new QWidget(card.frame);
	auto * box = new QVBoxLayout(card.editBox);
	box->setContentsMargins(10, 0, 10, 9);
	auto * caption = label(card.review < 0 ? qt_("Manual file content")
		: model_.candidateReview ? qt_("Manual TeX for this difference")
			: qt_("Manual content for this conflict"), card.editBox);
	box->addWidget(caption);
	card.editor = new QPlainTextEdit(chosenText(file(), review(card.review)), card.editBox);
	card.editor->setObjectName("conflictManualEditor");
	card.editor->setAccessibleName(caption->text());
	card.editor->setFont(QFontDatabase::systemFont(QFontDatabase::FixedFont));
	card.editor->setLineWrapMode(QPlainTextEdit::NoWrap);
	card.editor->setMinimumHeight(105);
	box->addWidget(card.editor);
	auto * row = new QHBoxLayout;
	row->addStretch();
	auto * cancel = new QPushButton(qt_("Cancel edit"), card.editBox);
	auto * save = new QPushButton(qt_("Save edit"), card.editBox);
	cancel->setAutoDefault(false);
	save->setAutoDefault(false);
	row->addWidget(cancel);
	row->addWidget(save);
	box->addLayout(row);
	qobject_cast<QVBoxLayout *>(card.frame->layout())->addWidget(card.editBox);
	QObject::connect(cancel, &QPushButton::clicked, &dialog_, [this, index] { endEdit(index, false); });
	QObject::connect(save, &QPushButton::clicked, &dialog_, [this, index] { endEdit(index, true); });
	card.editBox->show();
	card.editor->setFocus();
	updateStatus();
	QPointer<QWidget> editor = card.editBox;
	QTimer::singleShot(0, scroll_, [this, editor] {
		if (editor)
			scroll_->ensureWidgetVisible(editor, 7, 10);
	});
}


void SuperLyxConflictDialog::Impl::endEdit(int index, bool save)
{
	Card & card = cards_[index];
	if (!card.editBox)
		return;
	QString const text = save
		? card.editor->document()->toRawText().replace(QChar::ParagraphSeparator, QChar('\n')) : QString();
	card.editBox->hide();
	card.editBox->deleteLater();
	card.editBox = nullptr;
	card.editor = nullptr;
	if (save)
		select(index, Choice::Manual, text);
	else
		updateStatus();
}


void SuperLyxConflictDialog::Impl::focusCard(int index)
{
	if (index < 0 || index >= cards_.size())
		return;
	cardIndex_ = index;
	updateStatus();
	QPointer<QFrame> const frame = cards_[index].frame;
	QTimer::singleShot(0, scroll_, [this, frame] {
		if (frame && cardIndex_ < cards_.size() && cards_[cardIndex_].frame == frame) {
			QWidget * page = scroll_->widget();
			page->layout()->activate();
			scroll_->verticalScrollBar()->setValue(frame->mapTo(page, QPoint()).y() - 7);
		}
	});
}


void SuperLyxConflictDialog::Impl::move(int delta)
{
	if (fileIndex_ < 0)
		return;
	int const target = cardIndex_ + delta;
	if (target >= 0 && target < cards_.size()) {
		focusCard(target);
		return;
	}
	if (showingDiagnostics())
		return;
	int const newFile = fileIndex_ + delta;
	if (newFile >= 0 && newFile < model_.files.size()) {
		files_->setCurrentRow(newFile);
		focusCard(delta > 0 ? 0 : static_cast<int>(cards_.size()) - 1);
	}
}


void SuperLyxConflictDialog::Impl::showConversionView(bool diagnostics, int row)
{
	if (fileIndex_ == 0 && diagnosticsActive_ == diagnostics) {
		if (diagnostics)
			focusCard(row);
		else
			updateStatus();
		return;
	}
	diagnosticsActive_ = diagnostics;
	QSignalBlocker const guard(files_);
	files_->setCurrentRow(0);
	buildFile(0);
	if (diagnostics)
		focusCard(row);
}


void SuperLyxConflictDialog::Impl::updateStatus()
{
	int const pending = model_.pending();
	badge_->setText(!model_.blocker.isEmpty() ? qt_("Blocked")
		: pending ? qt_("%1 unresolved").arg(pending)
			: model_.revalidationOnly ? qt_("Needs revalidation") : qt_("Ready"));
	remaining_->setText(!model_.blocker.isEmpty() ? qt_("Review cannot continue")
		: pending == 1 ? (model_.candidateReview ? qt_("1 decision left") : qt_("1 conflict left"))
		: pending ? (model_.candidateReview ? qt_("%1 decisions left") : qt_("%1 conflicts left")).arg(pending)
			: qt_("All decisions complete"));
	bool editing = false;
	for (int i = 0; i < cards_.size(); ++i) {
		Card const & card = cards_[i];
		Choice const choice = decision(card.review);
		Review const * item = review(card.review);
		QString text;
		QColor tone = colors_.incoming;
		if (card.editBox) {
			text = qt_("Editing");
			tone = colors_.accent;
			editing = true;
		} else if (!model_.blocker.isEmpty() || !file().decisionRequired || showingDiagnostics()) {
			text = file().autoMerged ? qt_("Independent edits preserved") : qt_("Read-only");
			tone = colors_.muted;
		} else if (choice == Choice::Unresolved) {
			text = qt_("●  Unresolved");
			tone = colors_.pending;
		} else if (item && item->defaulted) {
			text = qt_("✓  Safe normalization");
		} else {
			switch (choice) {
			case Choice::Local: text = qt_("✓  %1 selected").arg(file().localLabel); break;
			case Choice::Incoming: text = qt_("✓  %1 selected").arg(file().incomingLabel); break;
			case Choice::Manual: text = qt_("✓  Manual result"); break;
			case Choice::Remove: text = qt_("✓  Delete file"); break;
			case Choice::Unresolved: break;
			}
		}
		QString const activeStyle = i == cardIndex_
			? QStringLiteral("QFrame#conflictSurface { border-color: %1; }").arg(css(colors_.accent)) : QString();
		if (card.frame->styleSheet() != activeStyle)
			card.frame->setStyleSheet(activeStyle);
		card.state->setText(text);
		card.state->setStyleSheet(QStringLiteral("color: %1;").arg(css(tone)));
		if (card.left)
			card.left->setChecked(choice == Choice::Local);
		if (card.right)
			card.right->setChecked(choice == Choice::Incoming);
		if (card.remove)
			card.remove->setChecked(choice == Choice::Remove);
		if (card.edit)
			card.edit->setChecked(card.editBox || choice == Choice::Manual);
	}
	for (int i = 0; i < files_->count(); ++i) {
		ConflictFile const & entry = model_.files[i];
		int const left = model_.pending(entry);
		QString const state = !model_.blocker.isEmpty() ? qt_("Evidence") : left ? qt_("%1 pending").arg(left)
			: entry.decisionRequired ? qt_("✓ Resolved") : entry.autoMerged
				? qt_("✓ Merged") : qt_("Evidence");
		files_->item(i)->setText(QStringLiteral("%1\n%2").arg(entry.path, state));
	}
	if (diagnosticList_) {
		QSignalBlocker const guard(diagnosticList_);
		diagnosticList_->setCurrentRow(showingDiagnostics() ? cardIndex_ : -1);
		diagnosticList_->setEnabled(!editing);
	}
	if (sourceChoices_) {
		sourceChoices_->setChecked(fileIndex_ == 0 && !showingDiagnostics());
		sourceChoices_->setEnabled(!editing);
	}
	bool const navigatingFiles = !showingDiagnostics();
	previous_->setEnabled(!editing && fileIndex_ >= 0
		&& (cardIndex_ > 0 || (navigatingFiles && fileIndex_ > 0)));
	next_->setEnabled(!editing && fileIndex_ >= 0
		&& (cardIndex_ + 1 < cards_.size() || (navigatingFiles && fileIndex_ + 1 < model_.files.size())));
	files_->setEnabled(!editing);
	previewBand_->setVisible(!model_.candidateReview || (model_.blocker.isEmpty() && !showingDiagnostics()));
	proceed_->setEnabled(!editing && !showingDiagnostics() && model_.ready());
	if (!editing && !pending && model_.blocker.isEmpty() && !model_.ready())
		remaining_->setText(qt_("The review ranges could not be matched to the frozen source."));
	if (model_.candidateReview && !model_.syncNormalization && !model_.files.isEmpty())
		proceed_->setText(model_.files.front().reviews.isEmpty() ? qt_("Adopt LyX candidate")
			: qt_("Revalidate reviewed TeX"));
}


void SuperLyxConflictDialog::Impl::updatePreview()
{
	if (model_.candidateReview && (!model_.blocker.isEmpty() || showingDiagnostics()))
		return;
	if (fileIndex_ < 0) {
		preview_->display({}, {}, colors_.pending, false, false);
		return;
	}
	int const pending = model_.pending(file());
	previewCount_->setText(pending ? qt_("%1 pending").arg(pending) : QString());
	QString text;
	bool numbers = file().local.textAvailable || file().incoming.textAvailable;
	bool valid = true;
	if (decision(-1) == Choice::Remove || (!file().semanticUnits
		&& ((decision(-1) == Choice::Local && !file().local.available)
			|| (decision(-1) == Choice::Incoming && !file().incoming.available)))) {
		text = qt_("This file will be deleted.");
		numbers = false;
	} else if (file().canonical) {
		text = pending ? qt_("Confirm each change to the canonical LyX content.") : file().incoming.text;
		numbers = !pending;
	} else if (!numbers && !pending) {
		text = decision(-1) == Choice::Local ? file().local.description : file().incoming.description;
	} else {
		text = model_.draft(file(), true, &valid);
	}
	QString const marker = qt_("[Unresolved conflict]");
	QVector<Span> marks;
	int cursor = 0;
	while ((cursor = text.indexOf(marker, cursor)) >= 0) {
		int const end = cursor + static_cast<int>(marker.size());
		marks.push_back({cursor, end});
		cursor = end;
	}
	preview_->display({text, 1, 0, 0, false}, marks, colors_.pending, numbers, false);
	if (!marks.isEmpty())
		preview_->focusRange({text, 1, marks.front().start, marks.front().end, true});
	if (!valid)
		previewCount_->setText(qt_("Frozen source ranges unavailable"));
}


void SuperLyxConflictDialog::Impl::showFullSources()
{
	QDialog view(&dialog_);
	view.setWindowTitle(qt_("Full sources — %1").arg(file().path));
	auto * layout = new QVBoxLayout(&view);
	auto * panes = new QHBoxLayout;
	Review const * item = cards_.isEmpty() ? nullptr : review(cards_[cardIndex_].review);
	Snippet const local = snippet(reviewEvidence(file(), Side::Local, item), item ? &item->local : nullptr, true);
	Snippet const incoming = snippet(reviewEvidence(file(), Side::Incoming, item), item ? &item->incoming : nullptr, true);
	for (Side side : {Side::Local, Side::Incoming, Side::Base}) {
		if (side == Side::Base && (!baseline_->isChecked() || !file().base.available))
			continue;
		auto * column = new QVBoxLayout;
		QString const title = sourceTitle(file(), side, item);
		column->addWidget(label(title, &view));
		auto * pane = new SourcePane(&view);
		pane->setAccessibleName(title);
		Snippet const source = side == Side::Local ? local : side == Side::Incoming ? incoming
			: snippet(file().base, item ? &item->base : nullptr, true);
		if (item)
			column->addWidget(label(sourceLocation(source), &view));
		pane->display(source, changes(source, side == Side::Local ? incoming : local),
			side == Side::Local ? colors_.local : side == Side::Incoming ? colors_.incoming : colors_.accent,
			reviewEvidence(file(), side, item).textAvailable, false);
		column->addWidget(pane, 1);
		panes->addLayout(column, 1);
		QTimer::singleShot(0, pane, [pane, source] { pane->focusRange(source); });
	}
	layout->addLayout(panes, 1);
	auto * close = new QPushButton(qt_("Close"), &view);
	layout->addWidget(close, 0, Qt::AlignRight);
	QObject::connect(close, &QPushButton::clicked, &view, &QDialog::accept);
	view.resize(dialog_.size() * 0.9);
	view.exec();
}


void SuperLyxConflictDialog::Impl::showUpdatePreview()
{
	QDialog view(&dialog_);
	view.setWindowTitle(qt_("Compare update stages"));
	auto * outer = new QVBoxLayout(&view);
	auto * scroll = new QScrollArea(&view);
	scroll->setWidgetResizable(true);
	auto * page = new QWidget(scroll);
	auto * layout = new QVBoxLayout(page);
	for (QJsonValue const & value : model_.updatePreview.value("sections").toArray()) {
		QJsonObject const section = value.toObject();
		auto * title = label(section.value("label").toString(), page);
		emphasis(title, 1);
		layout->addWidget(title);
		QJsonArray const hunks = section.value("hunks").toArray();
		if (hunks.isEmpty())
			layout->addWidget(label(qt_("No differences."), page));
		for (QJsonValue const & part : hunks) {
			QJsonObject const hunk = part.toObject();
			QString const labelText = hunk.value("label").toString();
			if (!labelText.isEmpty()) {
				auto * explanation = label(labelText, page);
				explanation->setWordWrap(true);
				layout->addWidget(explanation);
			}
			auto * row = new QHBoxLayout;
			QJsonObject const before = hunk.value("before").toObject();
			QJsonObject const after = hunk.value("after").toObject();
			Snippet left{before.value("text").toString(), before.value("startLine").toInt(1), 0, 0, true};
			Snippet right{after.value("text").toString(), after.value("startLine").toInt(1), 0, 0, true};
			left.end = static_cast<int>(left.text.size());
			right.end = static_cast<int>(right.text.size());
			for (bool original : {true, false}) {
				auto * column = new QVBoxLayout;
				column->addWidget(label(section.value(original ? "beforeLabel" : "afterLabel").toString(), page));
				auto * pane = new SourcePane(page);
				pane->display(original ? left : right, original ? changes(left, right) : changes(right, left),
					original ? colors_.local : colors_.incoming);
				column->addWidget(pane);
				row->addLayout(column, 1);
			}
			layout->addLayout(row);
		}
	}
	layout->addStretch();
	scroll->setWidget(page);
	outer->addWidget(scroll, 1);
	auto * close = new QPushButton(qt_("Close"), &view);
	outer->addWidget(close, 0, Qt::AlignRight);
	QObject::connect(close, &QPushButton::clicked, &view, &QDialog::accept);
	view.resize(dialog_.size() * 0.85);
	view.exec();
}


SuperLyxConflictDialog::SuperLyxConflictDialog(QJsonObject const & payload, QJsonObject const & metadata,
	QWidget * parent, MediaLoader mediaLoader)
	: QDialog(parent), impl_(new Impl(*this, payload, metadata, std::move(mediaLoader)))
{}


SuperLyxConflictDialog::~SuperLyxConflictDialog() = default;


QJsonObject SuperLyxConflictDialog::submission() const
{
	return impl_->submission();
}

} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

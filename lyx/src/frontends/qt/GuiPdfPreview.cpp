// -*- C++ -*-

#include "GuiPdfPreview.h"

#include <QElapsedTimer>
#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include "FuncRequest.h"
#include "GuiInputMethod.h"
#include "GuiProjectDashboard.h"
#include "GuiView.h"
#include "GuiWorkArea.h"
#include "LiveEditingDocument.h"
#include "PaintedIcon.h"
#include "PdfPaperSettings.h"
#include "PdfPreviewControlPanel.h"
#include "PdfPreviewDivider.h"
#include "PdfPreviewRenderer.h"
#include "PreviewLanguage.h"
#include "WheelScroll.h"
#include "PdfTextSelection.h"
#include "qt_helpers.h"
#include "Buffer.h"
#include "BufferList.h"
#include "BufferView.h"
#include "FuncCode.h"
#include "LyXRC.h"
#include "Undo.h"
#include "support/FileName.h"

#include <QAbstractScrollArea>
#include <QAction>
#include <QActionGroup>
#include <QApplication>
#include <QClipboard>
#include <QComboBox>
#include <QContextMenuEvent>
#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDesktopServices>
#include <QDoubleSpinBox>
#include <QEvent>
#include <QFile>
#include <QFileInfo>
#include <QDir>
#include <QEventLoop>
#include <QImage>
#include <QHBoxLayout>
#include <QIcon>
#include <QIODevice>
#include <QJsonDocument>
#include <QJsonArray>
#include <QJsonObject>
#include <QKeyEvent>
#include <QKeySequence>
#include <QLabel>
#include <QLayout>
#include <QLineF>
#include <QMenu>
#include <QMessageBox>
#include <QMouseEvent>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPdfDocument>
#include <QPainter>
#include <QPainterPath>
#include <QPointer>
#include <QProcess>
#include <QProcessEnvironment>
#include <QRegularExpression>
#include <QResizeEvent>
#include <QScrollBar>
#include <QSettings>
#include <QShortcut>
#include <QSizePolicy>
#include <QStringList>
#include <QStyle>
#include <QTimer>
#include <QToolButton>
#include <QUrl>
#include <QUrlQuery>
#include <QUuid>
#include <QVBoxLayout>
#include <QWheelEvent>
#include <QWindow>
#include <QSignalBlocker>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <functional>
#include <memory>
#include <utility>

namespace lyx {
namespace frontend {

namespace {

constexpr qreal pdfScrollBaseline = 0.75;
constexpr int pdfPreviewMinimumWidth = 260;

QIcon syncArrowIcon(bool left)
{
	return paintedIcon(QSize(20, 20), [left](QPainter & painter, QSize const & size) {
		painter.scale(size.width() / 20.0, size.height() / 20.0);
		painter.setRenderHint(QPainter::Antialiasing, true);
		painter.setPen(Qt::NoPen);
		painter.setBrush(QColor(QStringLiteral("#2787e8")));
		painter.drawEllipse(QRectF(1.0, 1.0, 18.0, 18.0));
		painter.setPen(QPen(Qt::white, 2.0, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
		if (left) {
			painter.translate(20.0, 0.0);
			painter.scale(-1.0, 1.0);
		}
		painter.drawLine(QPointF(5.5, 10.0), QPointF(14.0, 10.0));
		painter.drawLine(QPointF(10.5, 6.5), QPointF(14.0, 10.0));
		painter.drawLine(QPointF(10.5, 13.5), QPointF(14.0, 10.0));
	});
}

enum class PdfPreviewSymbol { Moon, Sun, FitWidth, OpenInReader, Timer };

void paintPdfPreviewSymbol(QPainter & painter, PdfPreviewSymbol symbol, QColor const & color)
{
	painter.setRenderHint(QPainter::Antialiasing);
	painter.setPen(QPen(color, 1.25, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
	QPainterPath path;
	if (symbol == PdfPreviewSymbol::Moon) {
		path.moveTo(8.8, 2.1);
		path.cubicTo(4.5, 1.5, 1.4, 5.1, 2.3, 9.4);
		path.cubicTo(3.4, 13.9, 9.8, 15.8, 13.8, 11.3);
		path.cubicTo(9.3, 12.3, 5.5, 6.9, 8.8, 2.1);
	} else if (symbol == PdfPreviewSymbol::Sun) {
		painter.drawEllipse(QPointF(8, 8), 3.3, 3.3);
		for (int i = 0; i < 8; ++i) {
			painter.drawLine(QPointF(13.25, 8), QPointF(14.5, 8));
			painter.translate(8, 8);
			painter.rotate(45);
			painter.translate(-8, -8);
		}
	} else if (symbol == PdfPreviewSymbol::FitWidth) {
		path.moveTo(1.5, 4.5);
		path.lineTo(1.5, 11.5);
		path.moveTo(14.5, 4.5);
		path.lineTo(14.5, 11.5);
		path.moveTo(3.5, 8);
		path.lineTo(12.5, 8);
		path.moveTo(6, 5.5);
		path.lineTo(3.5, 8);
		path.lineTo(6, 10.5);
		path.moveTo(10, 5.5);
		path.lineTo(12.5, 8);
		path.lineTo(10, 10.5);
	} else if (symbol == PdfPreviewSymbol::Timer) {
		painter.drawEllipse(QPointF(8, 8), 5.6, 5.6);
		path.moveTo(8, 4.5);
		path.lineTo(8, 8);
		path.lineTo(10.6, 9.5);
	} else {
		path.moveTo(6.5, 3);
		path.lineTo(2.5, 3);
		path.lineTo(2.5, 13.5);
		path.lineTo(13, 13.5);
		path.lineTo(13, 9.5);
		path.moveTo(7, 9);
		path.lineTo(13.5, 2.5);
		path.moveTo(9.5, 2.5);
		path.lineTo(13.5, 2.5);
		path.lineTo(13.5, 6.5);
	}
	painter.drawPath(path);
}

class PdfPreviewIconButton final : public QToolButton {
public:
	PdfPreviewIconButton(PdfPreviewSymbol symbol, QWidget * parent)
		: QToolButton(parent), symbol_(symbol)
	{
		updateIcon();
	}

	void setSymbol(PdfPreviewSymbol symbol)
	{
		if (symbol_ == symbol)
			return;
		symbol_ = symbol;
		updateIcon();
	}

protected:
	void changeEvent(QEvent * event) override
	{
		QToolButton::changeEvent(event);
		if (event->type() == QEvent::PaletteChange)
			updateIcon();
	}

private:
	void updateIcon()
	{
		QPalette const colors = palette();
		setIcon(paintedIcon(QSize(16, 16), [symbol = symbol_, colors](QPainter & painter,
			QSize const & size, QIcon::Mode mode, QIcon::State state) {
			painter.scale(size.width() / 16.0, size.height() / 16.0);
			QPalette::ColorGroup const group = mode == QIcon::Disabled ? QPalette::Disabled : colors.currentColorGroup();
			QPalette::ColorRole const role = state == QIcon::On ? QPalette::HighlightedText : QPalette::ButtonText;
			paintPdfPreviewSymbol(painter, symbol, colors.color(group, role));
		}));
	}

	PdfPreviewSymbol symbol_;
};


QString compilerDisplayName(QString const & engine)
{
	if (engine == QStringLiteral("xelatex"))
		return QStringLiteral("XeLaTeX");
	if (engine == QStringLiteral("lualatex"))
		return QStringLiteral("LuaLaTeX");
	return QStringLiteral("pdfLaTeX");
}


double adjacentZoomLevel(double current, int direction)
{
	static constexpr double levels[] = {
		25.0, 33.0, 50.0, 67.0, 75.0, 80.0, 90.0, 100.0,
		110.0, 125.0, 150.0, 175.0, 200.0, 250.0, 300.0, 400.0
	};
	if (direction > 0) {
		for (double const level : levels)
			if (level > current + 0.01)
				return level;
		return levels[std::size(levels) - 1];
	}
	for (int i = int(std::size(levels)) - 1; i >= 0; --i)
		if (levels[i] < current - 0.01)
			return levels[i];
	return levels[0];
}

bool validContextSchema(QString const & schema)
{
	return schema == QStringLiteral("lyx-workbench/native-launch/v1");
}

bool validBaseUrl(QString const & value)
{
	QUrl url(value);
	QString host = url.host().toLower();
	return url.isValid() && url.scheme() == QStringLiteral("http") &&
		(host == QStringLiteral("127.0.0.1") || host == QStringLiteral("localhost") ||
		 host == QStringLiteral("::1")) && url.port(-1) > 0 &&
		url.userInfo().isEmpty() && url.query().isEmpty() && url.fragment().isEmpty() &&
		(url.path().isEmpty() || url.path() == QStringLiteral("/"));
}

QString comparablePath(QString const & path)
{
	return QDir::cleanPath(QDir::fromNativeSeparators(QFileInfo(path).absoluteFilePath()))
		.toCaseFolded();
}

QString fileSha256(QString const & path)
{
	QFile file(path);
	QCryptographicHash hash(QCryptographicHash::Sha256);
	return file.open(QIODevice::ReadOnly) && hash.addData(&file)
		? QString::fromLatin1(hash.result().toHex()) : QString();
}

QJsonObject liveSyncFailure(QString const & code, QString const & message)
{
	return {{QStringLiteral("ok"), false}, {QStringLiteral("error"), code},
		{QStringLiteral("message"), message}};
}

// A rewindable QByteArray upload lets Qt replay a POST after the server closes
// the connection. The sync may already have changed Overleaf at that point.
class LiveSyncUpload final : public QIODevice {
public:
	explicit LiveSyncUpload(QByteArray body) : body_(std::move(body)) { open(QIODevice::ReadOnly); }
	bool isSequential() const override { return true; }
	bool reset() override { return false; }
	qint64 bytesAvailable() const override { return body_.size() - offset_ + QIODevice::bytesAvailable(); }

protected:
	qint64 readData(char * target, qint64 maxSize) override
	{
		qint64 const count = qMin(maxSize, qint64(body_.size()) - offset_);
		std::memcpy(target, body_.constData() + offset_, size_t(count));
		offset_ += count;
		return count;
	}
	qint64 writeData(char const *, qint64) override { return -1; }

private:
	QByteArray body_;
	qint64 offset_ = 0;
};

QString liveSyncErrorCode(QJsonObject const & error)
{
	static QRegularExpression const codePattern(QStringLiteral("\\A[A-Z][A-Z0-9_]{0,79}\\z"));
	QString const code = error.value(QStringLiteral("code")).toString();
	return codePattern.match(code).hasMatch() ? code : QStringLiteral("LIVE_SYNC_FAILED");
}

void copyLiveSyncFields(QJsonObject & result, QJsonObject const & response)
{
	static QRegularExpression const token(QStringLiteral("\\A[a-z0-9-]{1,64}\\z"));
	static QRegularExpression const commit(QStringLiteral("\\A(?:[a-f0-9]{40}|[a-f0-9]{64})\\z"));
	static QRegularExpression const sha256(QStringLiteral("\\A[a-f0-9]{64}\\z"));
	for (QString const & key : {QStringLiteral("appliedDirection"), QStringLiteral("reason"),
	    QStringLiteral("conflictId"), QStringLiteral("conflictKind"), QStringLiteral("candidateId")}) {
		QString const value = response.value(key).toString();
		if (token.match(value).hasMatch())
			result.insert(key, value);
	}
	QString const remoteCommit = response.value(QStringLiteral("remoteCommit")).toString();
	if (commit.match(remoteCommit).hasMatch())
		result.insert(QStringLiteral("remoteCommit"), remoteCommit);
	QString const canonicalDigest = response.value(QStringLiteral("canonicalDigest")).toString();
	if (sha256.match(canonicalDigest).hasMatch())
		result.insert(QStringLiteral("canonicalDigest"), canonicalDigest);
	QJsonObject const error = response.value(QStringLiteral("error")).toObject();
	if (error.isEmpty())
		return;
	QJsonObject publicError{{QStringLiteral("code"), liveSyncErrorCode(error)}};
	QJsonObject const writeback = error.value(QStringLiteral("writeback")).toObject();
	QString const state = writeback.value(QStringLiteral("state")).toString();
	if (token.match(state).hasMatch()) {
		QJsonValue const attempted = writeback.value(QStringLiteral("remoteMutationAttempted"));
		publicError.insert(QStringLiteral("writeback"), QJsonObject{
			{QStringLiteral("state"), state}, {QStringLiteral("retryAllowed"), false},
			{QStringLiteral("remoteMutationAttempted"), attempted.isBool() ? attempted : QJsonValue::Null}});
	}
	result.insert(QStringLiteral("error"), publicError);
}

bool pathEscapesRoot(QString const & path)
{
	QString const clean = QDir::cleanPath(QDir::fromNativeSeparators(path));
	return clean == QStringLiteral("..") || clean.startsWith(QStringLiteral("../"));
}

void performanceTrace(QString const & event, QJsonObject fields = QJsonObject())
{
	QByteArray const traceRoot = qgetenv("LYX_WORKBENCH_PERF_TRACE_DIR");
	if (traceRoot.isEmpty())
		return;
	qint64 const now = QDateTime::currentMSecsSinceEpoch();
	fields.insert(QStringLiteral("schema"), QStringLiteral("lyx-workbench/save-latency-trace/v1"));
	fields.insert(QStringLiteral("process"), QStringLiteral("lyx"));
	fields.insert(QStringLiteral("pid"), double(QCoreApplication::applicationPid()));
	fields.insert(QStringLiteral("ts"), QDateTime::fromMSecsSinceEpoch(now, Qt::UTC).toString(Qt::ISODateWithMs));
	fields.insert(QStringLiteral("epochMs"), double(now));
	fields.insert(QStringLiteral("event"), event);
	QString const tracePath = QDir(QString::fromLocal8Bit(traceRoot)).filePath(
		QStringLiteral("lyx-%1.jsonl").arg(QCoreApplication::applicationPid()));
	QFile file(tracePath);
	if (!file.open(QIODevice::WriteOnly | QIODevice::Append | QIODevice::Text))
		return;
	QByteArray line = QJsonDocument(fields).toJson(QJsonDocument::Compact);
	line.append('\n');
	file.write(line);
}

} // namespace

class PdfPreviewCanvas : public QAbstractScrollArea {
public:
	struct Location {
		int page = -1;
		QPointF point;
	};

	explicit PdfPreviewCanvas(QWidget * parent = nullptr)
		: QAbstractScrollArea(parent) {
		setBackgroundRole(QPalette::Dark);
		setAutoFillBackground(true);
		setFocusPolicy(Qt::ClickFocus);
		viewport()->setMouseTracking(true);
		viewport()->setAttribute(Qt::WA_OpaquePaintEvent);
		viewport()->setAttribute(Qt::WA_NoSystemBackground);
		verticalScrollBar()->setSingleStep(48);
		horizontalScrollBar()->setSingleStep(48);
		renderer_.setUpdateHandler([this]() { viewport()->update(); });
		renderer_.setDarkPaperColor(pdfBackgroundColor(paperSettings_).rgb());
		scrollClock_.start();
		highlightTimer_ = new QTimer(this);
		highlightTimer_->setSingleShot(true);
		connect(highlightTimer_, &QTimer::timeout, this, [this]() {
			highlight_ = QRectF();
			viewport()->update();
		});
	}

	void setDocument(QPdfDocument * document, QString const & path = {}) {
		bool const keepPosition = pageCount() > 0 && document && document->pageCount() > 0;
		pendingScrollDistance_ = 0.0;
		pendingHorizontalScrollDistance_ = 0.0;
		scrollFramePending_ = false;
		wheelSequence_ = {};
		document_ = document;
		pageSizes_.clear();
		if (document_) {
			int const count = document_->pageCount();
			pageSizes_.reserve(count);
			for (int i = 0; i < count; ++i)
				pageSizes_.push_back(document_->pagePointSize(i));
		}
		firstPaintPending_ = document_ != nullptr;
		renderer_.setSource(path);
		selection_.resetDocument();
		page_ = keepPosition ? qMin(page_, pageCount() - 1) : 0;
		clickedLocation_ = Location();
		clearSelection();
		highlight_ = QRectF();
		highlightTimer_->stop();
		if (fitWidth_)
			setFitWidth();
		else
			updateGeometryState();
		if (keepPosition) {
			updateCurrentPage();
		} else {
			horizontalScrollBar()->setValue(0);
			verticalScrollBar()->setValue(0);
		}
		viewport()->update();
	}
	int page() const { return page_; }
	int pageCount() const { return int(pageSizes_.size()); }
	qreal zoom() const { return zoom_; }

	Location inverseLocation() {
		for (int page = selection_.firstPage(); page >= 0 && page <= selection_.lastPage(); ++page) {
			QPdfSelection const * selection = selection_.selectionOnPage(page);
			if (!selection || selection->text().trimmed().isEmpty())
				continue;
			for (int index = selection->startIndex(); index < selection->endIndex(); ++index) {
				QPdfSelection const glyph = document_->getSelectionAtIndex(page, index, 1);
				if (glyph.boundingRectangle().isValid() && !glyph.text().trimmed().isEmpty())
					return {page, glyph.boundingRectangle().center()};
			}
		}
		QPointF const scrollOffset(horizontalScrollBar()->value(), verticalScrollBar()->value());
		QRectF const visible = QRectF(viewport()->rect()).translated(scrollOffset);
		if (clickedLocation_.page >= 0
		    && visible.contains(pageRect(clickedLocation_.page).topLeft()
			+ clickedLocation_.point * zoom_))
			return clickedLocation_;

		Location nearest;
		qreal largestArea = 0.0;
		for (int page = 0; page < pageCount(); ++page) {
			QRectF const rect = pageRect(page);
			if (rect.top() >= visible.bottom())
				break;
			QRectF const intersection = rect.intersected(visible);
			qreal const area = intersection.width() * intersection.height();
			if (area > largestArea) {
				nearest = {page, (intersection.center() - rect.topLeft()) / zoom_};
				largestArea = area;
			}
		}
		return nearest;
	}

	void setZoom(qreal zoom) {
		fitWidth_ = false;
		setVerticalScrollBarPolicy(Qt::ScrollBarAsNeeded);
		applyZoom(zoom);
	}

	void setFitWidth() {
		fitWidth_ = true;
		bool const hasPages = pageCount() > 0;
		// An as-needed vertical scrollbar can alternately shrink the fitted page
		// just enough to hide itself and then make the page overflow again.
		setVerticalScrollBarPolicy(hasPages ? Qt::ScrollBarAlwaysOn : Qt::ScrollBarAsNeeded);
		qreal const pageWidth = hasPages ? pageSizes_[page_].width() : 0.0;
		qreal const availableWidth = maximumViewportSize().width() - 2.0 * margin_;
		applyZoom(pageWidth > 0.0 ? availableWidth / pageWidth : zoom_);
	}

	void setPage(int page) {
		if (pageCount() == 0)
			return;
		int const previous = page_;
		page_ = qBound(0, page, pageCount() - 1);
		updateGeometryState();
		centerOnPage(page_);
		viewport()->update();
		if (page_ != previous && pageChangedHandler_)
			pageChangedHandler_(page_);
	}

	void showLocation(int page, QPointF point, QRectF highlight = QRectF()) {
		pendingScrollDistance_ = 0.0;
		pendingHorizontalScrollDistance_ = 0.0;
		scrollFramePending_ = false;
		wheelSequence_ = {};
		setPage(page);
		QRectF const rect = pageRect(page);
		QPointF const target = rect.topLeft() + point * zoom_;
		QRectF const mark = highlight.isValid()
			? QRectF(rect.topLeft() + highlight.topLeft() * zoom_, highlight.size() * zoom_)
			: QRectF(target - QPointF(7.0, 4.5), QSizeF(14.0, 9.0));
		highlight_ = rect.intersected(mark);
		centerOn(target);
		highlightTimer_->start(2200);
		viewport()->update();
	}

	void setInverseHandler(std::function<void(int, QPointF)> handler) {
		inverseHandler_ = std::move(handler);
	}
	void setZoomChangedHandler(std::function<void(qreal)> handler) {
		zoomChangedHandler_ = std::move(handler);
	}
	void setPageChangedHandler(std::function<void(int)> handler) {
		pageChangedHandler_ = std::move(handler);
	}
	void setFirstPaintHandler(std::function<void(int, qint64)> handler) {
		firstPaintHandler_ = std::move(handler);
	}
	void setDarkAppearance(bool dark) {
		setAppearance(dark ? Appearance::Dark : Appearance::Original);
	}
	QColor graphicPaper() const {
		return darkAppearance() ? QColor::fromRgb(renderer_.darkPaperColor()) : QColor(Qt::white);
	}
	void setDarkAppearanceChangedHandler(std::function<void(bool)> handler) {
		darkAppearanceChangedHandler_ = std::move(handler);
		darkAppearanceChangedHandler_(darkAppearance());
	}
	void addAppearanceActions(QMenu * menu) {
		QActionGroup * group = new QActionGroup(menu);
		auto addChoice = [&](QString const & label, Appearance value) {
			QAction * action = menu->addAction(label);
			group->addAction(action);
			action->setCheckable(true);
			action->setChecked(appearance_ == value);
			connect(menu, &QMenu::aboutToShow, action, [this, action, value] {
				action->setChecked(appearance_ == value);
			});
			connect(action, &QAction::triggered, this, [this, value] {
				setAppearance(value);
			});
		};
		addChoice(qt_("Follow LyX Theme"), Appearance::FollowTheme);
		addChoice(qt_("Dark"), Appearance::Dark);
		addChoice(qt_("Original Colors"), Appearance::Original);
		menu->addSeparator();
		QAction * paper = menu->addAction(qt_("Dark PDF paper..."));
		paper->setObjectName(QStringLiteral("pdfDarkPaperSettings"));
		connect(paper, &QAction::triggered, this, [this] { openPaperSettings(); });
	}
	bool scrollWheel(QPoint const & pixelDelta, QPoint const & angleDelta, Qt::ScrollPhase phase,
	                 qreal multiplier = 1.0,
	                 Qt::Orientation orientation = Qt::Vertical) {
		bool const vertical = orientation == Qt::Vertical;
		qreal const pixelDistance = vertical ? pixelDelta.y() : pixelDelta.x();
		int const angle = vertical ? angleDelta.y() : angleDelta.x();
		if (!angle && qFuzzyIsNull(pixelDistance))
			return false;
		qint64 const now = scrollClock_.elapsed();
		bool const wasPrecision = wheelSequence_.precision();
		int const angleDistance = wheelSequence_.accept(angle,
			!pixelDelta.isNull() || (angleDelta.x() && angleDelta.y()), phase, now);
		bool const precision = wheelSequence_.precision();
		QScrollBar * bar = vertical ? verticalScrollBar() : horizontalScrollBar();
		qreal distance = !qFuzzyIsNull(pixelDistance) ? pixelDistance
			: angleDistance / 120.0 * bar->singleStep() * 3.0;
		distance *= multiplier;
		if (qFuzzyIsNull(distance))
			return false;
		if (precision != wasPrecision) {
			pendingScrollDistance_ = 0;
			pendingHorizontalScrollDistance_ = 0;
		}
		bool const wasIdle = !scrollFramePending_
			&& qAbs(pendingScrollDistance_) < 0.5
			&& qAbs(pendingHorizontalScrollDistance_) < 0.5;
		if (wasIdle)
			scrollLastFrameMs_ = now - (precision ? 3 : 0);
		qreal & pending = vertical ? pendingScrollDistance_ : pendingHorizontalScrollDistance_;
		pending = addScrollInput(pending, precision ? 0.74 * distance : distance,
			precision, vertical ? viewport()->height() : viewport()->width());
		scheduleScrollFrame();
		return true;
	}

protected:
	void contextMenuEvent(QContextMenuEvent * event) override {
		QMenu menu(this);
		addAppearanceActions(menu.addMenu(qt_("PDF Appearance")));
		menu.exec(event->globalPos());
		event->accept();
	}

	void changeEvent(QEvent * event) override {
		QAbstractScrollArea::changeEvent(event);
		if (event->type() == QEvent::PaletteChange
		    && appearance_ == Appearance::FollowTheme)
			updateAppearance();
	}

	bool eventFilter(QObject * watched, QEvent * event) override {
		if (watched == frameWindow_ && event->type() == QEvent::UpdateRequest &&
		    scrollFramePending_)
			// This event is already paced for the current screen. Committing
			// immediately avoids an extra event-loop turn on every PDF frame.
			commitScrollFrame();
		return QAbstractScrollArea::eventFilter(watched, event);
	}

	bool event(QEvent * event) override {
		if (event->type() == QEvent::ShortcutOverride && selection_.hasSelection()
		    && static_cast<QKeyEvent *>(event)->matches(QKeySequence::Copy)) {
			event->accept();
			return true;
		}
		return QAbstractScrollArea::event(event);
	}

	void keyPressEvent(QKeyEvent * event) override {
		if (selection_.hasSelection() && event->matches(QKeySequence::Copy)) {
			QStringList text;
			for (int page = selection_.firstPage(); page <= selection_.lastPage(); ++page) {
				QPdfSelection const * selection = selection_.selectionOnPage(page);
				if (selection && !selection->text().trimmed().isEmpty())
					text.append(selection->text());
			}
			if (!text.isEmpty())
				QApplication::clipboard()->setText(text.join(QLatin1Char('\n')));
			event->accept();
			return;
		}
		QAbstractScrollArea::keyPressEvent(event);
	}

	void mousePressEvent(QMouseEvent * event) override {
		if (event->button() != Qt::LeftButton) {
			QAbstractScrollArea::mousePressEvent(event);
			return;
		}
		setFocus(Qt::MouseFocusReason);
		clearSelection();
		clickedLocation_ = locationAt(event->position());
		selectionPress_ = event->position();
		selecting_ = clickedLocation_.page >= 0;
		event->accept();
	}

	void mouseMoveEvent(QMouseEvent * event) override {
		if (selecting_ && event->buttons().testFlag(Qt::LeftButton)) {
			updateSelection(event->position());
			event->accept();
			return;
		}
		QAbstractScrollArea::mouseMoveEvent(event);
	}

	void mouseReleaseEvent(QMouseEvent * event) override {
		if (selecting_ && event->button() == Qt::LeftButton) {
			updateSelection(event->position());
			selecting_ = false;
			viewport()->unsetCursor();
			if (dragAnchor_.page >= 0) {
				selection_.commitDrag(dragAnchor_, dragCursor_);
				dragAnchor_ = {};
				dragCursor_ = {};
				viewport()->update();
			}
			event->accept();
			return;
		}
		QAbstractScrollArea::mouseReleaseEvent(event);
	}

	void mouseDoubleClickEvent(QMouseEvent * event) override {
		if (event->button() == Qt::LeftButton) {
			clearSelection();
			clickedLocation_ = locationAt(event->position());
			if (clickedLocation_.page >= 0 && inverseHandler_) {
				inverseHandler_(clickedLocation_.page, clickedLocation_.point);
				event->accept();
				return;
			}
		}
		QAbstractScrollArea::mouseDoubleClickEvent(event);
	}

	void resizeEvent(QResizeEvent * event) override {
		QAbstractScrollArea::resizeEvent(event);
		if (fitWidth_)
			setFitWidth();
		else
			updateGeometryState();
	}

	void scrollContentsBy(int, int) override {
		// QAbstractScrollArea normally shifts the existing backing-store pixels and
		// repaints only the exposed strip. During continuous touchpad scrolling that
		// can present old and new PDF positions in one frame. Cached PDF pages make a
		// complete viewport repaint both cheap and visually atomic.
		viewport()->update();
	}

	void wheelEvent(QWheelEvent * event) override {
		if (pageCount() == 0) {
			event->ignore();
			return;
		}
		Qt::KeyboardModifiers const modifiers =
			effectiveKeyboardModifiers(event->modifiers());
		bool const fastScroll = modifiers.testFlag(Qt::AltModifier);
		QPoint const wheelAngle = event->angleDelta();
		qreal const normalScrollMultiplier =
			pdfScrollBaseline * lyxrc.pdf_preview_scroll_speed;
		if (modifiers.testFlag(Qt::ControlModifier) && !fastScroll) {
			qreal steps = wheelAngleDelta(*event).y() / 120.0;
			if (qFuzzyIsNull(steps) && !event->pixelDelta().isNull())
				steps = event->pixelDelta().y() / 120.0;
			if (qFuzzyIsNull(steps)) {
				event->accept();
				return;
			}
			QPointF const viewportPoint = event->position();
			QPointF const documentPoint = viewportPoint + QPointF(
				horizontalScrollBar()->value(), verticalScrollBar()->value());
			int anchorPage = -1;
			QPointF anchorPoint;
			mapDocumentPoint(documentPoint, anchorPage, anchorPoint);
			qreal const oldZoom = zoom_;
			setZoom(zoom_ * std::pow(1.12, steps));
			if (anchorPage >= 0 && !qFuzzyCompare(oldZoom, zoom_)) {
				QPointF const newDocumentPoint = pageRect(anchorPage).topLeft()
					+ anchorPoint * zoom_;
				horizontalScrollBar()->setValue(qMax(0, int(newDocumentPoint.x() - viewportPoint.x())));
				verticalScrollBar()->setValue(qMax(0, int(newDocumentPoint.y() - viewportPoint.y())));
			}
			event->accept();
			return;
		}

		if (modifiers.testFlag(Qt::ShiftModifier) && !fastScroll) {
			QPoint pixelDelta = event->pixelDelta();
			QPoint angleDelta = wheelAngle;
			// Windows commonly reports Shift+wheel on the vertical axis. Preserve
			// the standard convention by routing that distance horizontally.
			if (std::abs(pixelDelta.y()) > std::abs(pixelDelta.x()))
				pixelDelta = QPoint(pixelDelta.y(), 0);
			if (std::abs(angleDelta.y()) > std::abs(angleDelta.x()))
				angleDelta = QPoint(angleDelta.y(), 0);
			if (scrollWheel(pixelDelta, angleDelta, event->phase(), normalScrollMultiplier,
			                Qt::Horizontal)) {
				event->accept();
				return;
			}
		}

		auto const verticalFastScrollDelta = [fastScroll](QPoint delta) {
			// Some Windows touchpad stacks expose Alt+vertical scrolling as a
			// horizontal wheel event. Restore the vertical axis here instead of
			// letting QAbstractScrollArea move the horizontal scrollbar.
			if (fastScroll && std::abs(delta.x()) > std::abs(delta.y()))
				return QPoint(0, delta.x());
			return delta;
		};
		QPoint const pixelDelta =
			verticalFastScrollDelta(event->pixelDelta());
		QPoint const angleDelta =
			verticalFastScrollDelta(wheelAngle);
		qreal const multiplier = normalScrollMultiplier
			* (fastScroll ? lyxrc.alt_scroll_multiplier : 1.0);
		if (scrollWheel(pixelDelta, angleDelta, event->phase(), multiplier)) {
			event->accept();
			return;
		}
		QAbstractScrollArea::wheelEvent(event);
	}

	void paintEvent(QPaintEvent *) override {
		QPainter painter(viewport());
		bool const dark = darkAppearance();
		QRectF const visible = viewport()->rect();
		painter.fillRect(visible, dark ? QColor(31, 31, 31) : QColor(226, 230, 236));
		if (pageCount() == 0)
			return;
		qint64 renderMs = 0;
		int paintedPage = -1;
		int const horizontal = horizontalScrollBar()->value();
		int const vertical = verticalScrollBar()->value();
		int const first = pageAtOrBefore(vertical);
		int i = first;
		QList<int> visiblePages;
		qreal const dpr = viewport()->devicePixelRatioF();
		QColor const paper = graphicPaper();
		painter.setRenderHint(QPainter::SmoothPixmapTransform, true);
		renderer_.beginFrame(dpr);
		for (; i < pageCount() && pageTops_[i] < qreal(vertical) + viewport()->height(); ++i) {
			QRectF const rect = pageRect(i).translated(-horizontal, -vertical);
			if (!rect.intersects(visible))
				continue;
			visiblePages.append(i);
			painter.fillRect(rect, paper);
			if (renderer_.paintPageRaster(painter, i, rect, visible, dark, paper,
				firstPaintPending_ ? &renderMs : nullptr))
				paintedPage = i;
			QList<QPolygonF> const bounds = selection_.boundsOnPage(i, dragAnchor_, dragCursor_);
			if (!bounds.isEmpty()) {
				painter.save();
				painter.setClipRect(rect);
				painter.translate(rect.topLeft());
				painter.scale(zoom_, zoom_);
				painter.setPen(Qt::NoPen);
				painter.setBrush(QColor(39, 135, 232, 100));
				for (QPolygonF const & region : bounds)
					painter.drawPolygon(region);
				painter.restore();
			}
			painter.setPen(QPen(dark ? QColor(68, 68, 68) : QColor(Qt::gray)));
			painter.drawRect(rect);
		}
		if (first > 0)
			renderer_.prefetchPage(first - 1, pageSizes_[first - 1] * zoom_, dark);
		if (i < pageCount())
			renderer_.prefetchPage(i, pageSizes_[i] * zoom_, dark);
		renderer_.endFrame();
		selection_.queueFormulaAnalysis(renderer_, page_, visiblePages, [this](int page) {
			if (dragAnchor_.page >= 0 && (dragAnchor_.page == page || dragCursor_.page == page)) {
				dragAnchor_ = selection_.hitAt(clickedLocation_.page, clickedLocation_.point, true);
				updateSelection(dragPosition_);
			}
			viewport()->update();
		});
		if (!highlight_.isNull()) {
			QRectF h = highlight_.translated(-horizontalScrollBar()->value(),
				-verticalScrollBar()->value());
			painter.fillRect(h, QColor(255, 220, 80, 100));
			painter.setPen(QPen(Qt::darkYellow));
			painter.drawRect(h);
		}
		if (firstPaintPending_ && paintedPage >= 0) {
			firstPaintPending_ = false;
			if (firstPaintHandler_)
				firstPaintHandler_(paintedPage, renderMs);
		}
	}

private:
	void clearSelection() {
		selecting_ = false;
		dragAnchor_ = {};
		dragCursor_ = {};
		selection_.clear();
		viewport()->unsetCursor();
		viewport()->update();
	}

	void updateSelection(QPointF const & point) {
		dragPosition_ = point;
		if (dragAnchor_.page < 0) {
			if (QLineF(selectionPress_, point).length() <= 2.0)
				return;
			dragAnchor_ = selection_.hitAt(clickedLocation_.page, clickedLocation_.point, true);
			if (dragAnchor_.page < 0) {
				selecting_ = false;
				return;
			}
			viewport()->setCursor(Qt::IBeamCursor);
		}
		Location const location = locationAt(point, true);
		PdfTextSelection::Hit const cursor = selection_.hitAt(location.page, location.point, false);
		if (cursor.page < 0)
			return;
		bool const hadCursor = dragCursor_.page >= 0;
		PdfTextSelection::Hit const previous = hadCursor ? dragCursor_ : dragAnchor_;
		dragCursor_ = cursor;
		if (!previous.formula && !cursor.formula && previous.order() == cursor.order())
			return;
		if (hadCursor && previous.page == cursor.page && previous.formula && cursor.formula
		    && previous.formula->first == cursor.formula->first)
			return;

		int const horizontal = horizontalScrollBar()->value();
		int const vertical = verticalScrollBar()->value();
		QRectF dirty;
		for (int page = pageAtOrBefore(vertical);
		     page < pageCount() && pageTops_[page] < qreal(vertical) + viewport()->height(); ++page) {
			QPointF const origin = pageRect(page).topLeft() - QPointF(horizontal, vertical);
			for (QPolygonF const & polygon : selection_.dragBoundsOnPage(page, previous, cursor)) {
				QRectF const rect = polygon.boundingRect();
				dirty = dirty.united(QRectF(origin + rect.topLeft() * zoom_, rect.size() * zoom_));
			}
		}
		if (!dirty.isEmpty())
			viewport()->update(dirty.toAlignedRect().adjusted(-1, -1, 1, 1));
	}

	void applyZoom(qreal zoom) {
		qreal const previous = zoom_;
		zoom_ = qBound(qreal(0.25), zoom, qreal(4.0));
		updateGeometryState();
		viewport()->update();
		if (!qFuzzyCompare(previous, zoom_) && zoomChangedHandler_)
			zoomChangedHandler_(zoom_);
	}

	void scheduleScrollFrame() {
		if (scrollFramePending_)
			return;
		scrollFramePending_ = true;

		QWidget * topLevel = window();
		QWindow * target = topLevel ? topLevel->windowHandle() : nullptr;
		if (frameWindow_ != target) {
			if (frameWindow_)
				frameWindow_->removeEventFilter(this);
			frameWindow_ = target;
			if (frameWindow_)
				frameWindow_->installEventFilter(this);
		}

		if (frameWindow_ && frameWindow_->isExposed())
			frameWindow_->requestUpdate();
		else
			queueScrollCommit();
	}

	void queueScrollCommit() {
		if (scrollCommitQueued_)
			return;
		scrollCommitQueued_ = true;
		QTimer::singleShot(0, this, [this]() {
			scrollCommitQueued_ = false;
			commitScrollFrame();
		});
	}

	void commitScrollFrame() {
		if (!scrollFramePending_)
			return;
		scrollFramePending_ = false;
		qint64 const now = scrollClock_.elapsed();
		qint64 const elapsed = qMax<qint64>(1, now - scrollLastFrameMs_);
		scrollLastFrameMs_ = now;
		auto const advance = [this, elapsed](QScrollBar * bar, qreal & pending) {
			// A half-pixel remainder cannot advance without reversing direction
			// on the next frame. Keep subpixels only for precision input.
			bool const precision = wheelSequence_.precision();
			int const pixels = wheelFrameStep(pending, double(elapsed), precision, bar->pageStep());
			if (!pixels) {
				if (!precision)
					pending = 0.0;
				return false;
			}
			int const previous = bar->value();
			int const next = qBound(bar->minimum(), previous - pixels, bar->maximum());
			bar->setValue(next);
			pending -= previous - next;
			if (next == (pixels > 0 ? bar->minimum() : bar->maximum())
			    || (!precision && qAbs(pending) <= 0.5))
				pending = 0.0;
			return next != previous;
		};
		if (advance(verticalScrollBar(), pendingScrollDistance_))
			updateCurrentPage();
		advance(horizontalScrollBar(), pendingHorizontalScrollDistance_);
		if (qAbs(pendingScrollDistance_) > 0.5
		    || qAbs(pendingHorizontalScrollDistance_) > 0.5)
			scheduleScrollFrame();
	}

	int pageAtOrBefore(qreal y) const {
		auto const upper = std::upper_bound(pageTops_.cbegin(), pageTops_.cend(), y);
		return qMax(0, int(upper - pageTops_.cbegin()) - 1);
	}

	QRectF pageRect(int page) const {
		if (page < 0 || page >= pageTops_.size())
			return QRectF();
		QSizeF const size = pageSizes_[page] * zoom_;
		qreal x = qMax(margin_, (viewport()->width() - size.width()) / 2.0);
		return QRectF(x, pageTops_[page], size.width(), size.height());
	}

	enum class Appearance { FollowTheme, Dark, Original };

	void setAppearance(Appearance appearance) {
		if (appearance_ == appearance)
			return;
		appearance_ = appearance;
		updateAppearance();
	}

	void updateAppearance() {
		if (darkAppearanceChangedHandler_)
			darkAppearanceChangedHandler_(darkAppearance());
		viewport()->update();
	}

	bool darkAppearance() const {
		return appearance_ == Appearance::Dark
			|| (appearance_ == Appearance::FollowTheme && isPaletteDark(palette()));
	}

	void openPaperSettings() {
		PdfPaperSettingsDialog dialog(paperSettings_, this);
		auto applyColor = [this](QColor const & color) {
			if (renderer_.setDarkPaperColor(color.rgb()) && darkAppearance())
				updateAppearance();
		};
		dialog.setBackgroundPreviewHandler(applyColor);
		if (dialog.exec() == QDialog::Accepted) {
			paperSettings_ = dialog.backgroundSettings();
			QSettings settings;
			writePdfBackgroundSettings(settings, paperSettings_);
		}
		applyColor(pdfBackgroundColor(paperSettings_));
	}

	void updateGeometryState() {
		pageTops_.clear();
		if (pageCount() == 0) {
			verticalScrollBar()->setRange(0, 0);
			horizontalScrollBar()->setRange(0, 0);
			return;
		}
		qreal nextTop = margin_;
		qreal width = viewport()->width();
		pageTops_.reserve(pageCount());
		for (QSizeF const & points : std::as_const(pageSizes_)) {
			QSizeF const size = points * zoom_;
			pageTops_.push_back(nextTop);
			nextTop += size.height() + gap_;
			width = qMax(width, size.width() + 2 * margin_);
		}
		qreal const height = nextTop + margin_ - gap_;
		verticalScrollBar()->setRange(0, qMax(0, int(height) - viewport()->height()));
		horizontalScrollBar()->setRange(0, qMax(0, int(width) - viewport()->width()));
		verticalScrollBar()->setPageStep(viewport()->height());
		horizontalScrollBar()->setPageStep(viewport()->width());
	}

	void centerOnPage(int page) {
		QRectF rect = pageRect(page);
		verticalScrollBar()->setValue(qMax(0, int(rect.center().y() - viewport()->height() / 2)));
	}

	void centerOn(QPointF point) {
		verticalScrollBar()->setValue(qMax(0, int(point.y() - viewport()->height() / 2)));
		horizontalScrollBar()->setValue(qMax(0, int(point.x() - viewport()->width() / 2)));
	}

	bool mapDocumentPoint(QPointF const & point, int & page, QPointF & pagePoint) const {
		if (!document_)
			return false;
		for (int i = 0; i < pageCount(); ++i) {
			QRectF const rect = pageRect(i);
			if (rect.contains(point)) {
				page = i;
				pagePoint = (point - rect.topLeft()) / zoom_;
				return true;
			}
		}
		return false;
	}

	void updateCurrentPage() {
		if (pageCount() == 0)
			return;
		qreal const centerY = verticalScrollBar()->value() + viewport()->height() / 2.0;
		int nearest = pageAtOrBefore(centerY);
		qreal const distancePastPage = centerY - pageRect(nearest).bottom();
		if (nearest + 1 < pageCount() && distancePastPage > pageTops_[nearest + 1] - centerY)
			++nearest;
		if (nearest != page_) {
			page_ = nearest;
			if (pageChangedHandler_)
				pageChangedHandler_(page_);
		}
	}

	Location locationAt(QPointF viewportPoint, bool nearestPage = false) const {
		if (pageCount() == 0)
			return {};
		QPointF const pos = viewportPoint + QPointF(horizontalScrollBar()->value(),
			verticalScrollBar()->value());
		int page = pageAtOrBefore(pos.y());
		QRectF rect = pageRect(page);
		if (!rect.contains(pos)) {
			if (!nearestPage)
				return {};
			if (page + 1 < pageCount() && pos.y() - rect.bottom() > pageTops_[page + 1] - pos.y())
				rect = pageRect(++page);
		}
		return {page, (pos - rect.topLeft()) / zoom_};
	}

	QPointer<QPdfDocument> document_;
	PdfTextSelection selection_{document_};
	QVector<QSizeF> pageSizes_;
	QVector<qreal> pageTops_;
	PdfPreviewRenderer renderer_{PdfPreviewRenderer::DarkRasterPolicy::PreservePhotosAndPlots};
	PdfBackgroundSettings paperSettings_ = readPdfBackgroundSettings(QSettings());
	Appearance appearance_ = Appearance::FollowTheme;
	Location clickedLocation_;
	QPointF selectionPress_;
	QPointF dragPosition_;
	PdfTextSelection::Hit dragAnchor_;
	PdfTextSelection::Hit dragCursor_;
	QRectF highlight_;
	QTimer * highlightTimer_ = nullptr;
	std::function<void(int, QPointF)> inverseHandler_;
	std::function<void(qreal)> zoomChangedHandler_;
	std::function<void(int)> pageChangedHandler_;
	std::function<void(int, qint64)> firstPaintHandler_;
	std::function<void(bool)> darkAppearanceChangedHandler_;
	QPointer<QWindow> frameWindow_;
	QElapsedTimer scrollClock_;
	qreal pendingScrollDistance_ = 0.0;
	qreal pendingHorizontalScrollDistance_ = 0.0;
	qint64 scrollLastFrameMs_ = 0;
	WheelScrollSequence wheelSequence_;
	qreal zoom_ = 1.0;
	int page_ = 0;
	bool fitWidth_ = true;
	bool scrollFramePending_ = false;
	bool scrollCommitQueued_ = false;
	bool firstPaintPending_ = false;
	bool selecting_ = false;
	static constexpr qreal margin_ = 18.0;
	static constexpr qreal gap_ = 18.0;
};

class PdfPreviewStateBadge final : public QLabel {
public:
	explicit PdfPreviewStateBadge(QWidget * parent)
		: QLabel(parent)
	{
		setObjectName(QStringLiteral("pdfStatusBadge"));
		setTextFormat(Qt::PlainText);
		setSizePolicy(QSizePolicy::Preferred, QSizePolicy::Fixed);
		QFont badgeFont = font();
		badgeFont.setWeight(QFont::DemiBold);
		setFont(badgeFont);
		resultTimer_.setSingleShot(true);
		connect(&resultTimer_, &QTimer::timeout, this, [this] {
			syncStage_.clear();
			checkpoint_ = -1;
			syncFailed_ = false;
			refresh();
		});
	}

	void setBuildStatus(QString const & status, QColor const & background)
	{
		if (buildStatus_ == status && background_ == background)
			return;
		buildStatus_ = status;
		background_ = background;
		refresh();
	}

	void setBuildDetail(QString const & detail)
	{
		if (buildDetail_ == detail)
			return;
		buildDetail_ = detail;
		refresh();
	}

	void setSyncStatus(QString const & message, int checkpoint, bool failed)
	{
		resultTimer_.stop();
		syncStage_ = message.simplified();
		syncDetail_ = message;
		if (checkpoint >= 0 || failed || checkpoint_ != GuiProjectDashboard::syncCheckpoints)
			checkpoint_ = checkpoint;
		syncFailed_ = failed;
		if (checkpoint < 0)
			resultTimer_.start(5000);
		refresh();
	}

	QSize sizeHint() const override
	{
		int const textWidth = qMax(fontMetrics().horizontalAdvance(buildStatus_),
			fontMetrics().horizontalAdvance(text()));
		return QSize(qMin(textWidth + 2 * padding_, 164), fontMetrics().height() + 7);
	}

	QSize minimumSizeHint() const override
	{
		return QSize(qMin(sizeHint().width(), 70), sizeHint().height());
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		painter.setRenderHint(QPainter::Antialiasing);
		QRectF const badge = QRectF(rect()).adjusted(0.5, 0.5, -0.5, -0.5);
		QPainterPath shape;
		shape.addRoundedRect(badge, 7, 7);
		painter.fillPath(shape, background_);
		if (syncFailed_)
			painter.strokePath(shape, QPen(QColor(QStringLiteral("#ff8b83"))));

		QRect const textArea = rect().adjusted(padding_, 1, -padding_, -4);
		painter.setPen(Qt::white);
		painter.drawText(textArea, Qt::AlignCenter,
			fontMetrics().elidedText(text(), Qt::ElideRight, textArea.width()));
		if (checkpoint_ >= 0) {
			QRectF progress(padding_, height() - 4, qMax(0, width() - 2 * padding_), 2);
			painter.fillRect(progress, QColor(255, 255, 255, 75));
			progress.setWidth(progress.width() * qMin(checkpoint_, GuiProjectDashboard::syncCheckpoints)
				/ GuiProjectDashboard::syncCheckpoints);
			painter.fillRect(progress, QColor(QStringLiteral("#63b8ff")));
		}
	}

private:
	void refresh()
	{
		QLabel::setText(syncStage_.isEmpty() ? buildStatus_ : syncStage_);
		QString detail = buildStatus_;
		if (!buildDetail_.isEmpty())
			detail += QLatin1Char('\n') + buildDetail_;
		if (!syncDetail_.isEmpty())
			detail += QStringLiteral("\n\n") + syncDetail_;
		if (checkpoint_ >= 0)
			detail += QStringLiteral(" (%1/%2)").arg(checkpoint_).arg(GuiProjectDashboard::syncCheckpoints);
		setToolTip(detail);
		setAccessibleDescription(detail);
		updateGeometry();
		update();
	}

	static constexpr int padding_ = 6;
	QTimer resultTimer_;
	QString buildStatus_;
	QString buildDetail_;
	QString syncStage_;
	QString syncDetail_;
	QColor background_ = QColor(QStringLiteral("#57606a"));
	int checkpoint_ = -1;
	bool syncFailed_ = false;
};

QNetworkRequest requestFor(QString const & url, QString const & capability) {
	QNetworkRequest request{QUrl(url)};
	request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
	request.setRawHeader("X-LyX-Workbench-Capability", capability.toUtf8());
	return request;
}

GuiPdfPreview::GuiPdfPreview(GuiView & parent)
	: DockView(parent, "pdf-preview", qt_("PDF Preview"), Qt::RightDockWidgetArea, Qt::WindowFlags()),
	  guiView_(parent), document_(new QPdfDocument(this)), network_(new QNetworkAccessManager(this)), statusTimer_(new QTimer(this)) {
	setMinimumWidth(pdfPreviewMinimumWidth);

	auto * titleBar = new PdfPreviewControlPanel(this);
	QLabel * titleLabel = new QLabel(qt_("PDF Preview"), titleBar);
	titleLabel->setObjectName(QStringLiteral("pdfPreviewTitle"));
	titleLabel->setStyleSheet(QStringLiteral("QLabel { font-weight: 600; }"));
	titleLabel->setSizePolicy(QSizePolicy::Minimum, QSizePolicy::Preferred);
	statusLabel_ = new PdfPreviewStateBadge(titleBar);
	statusLabel_->setBuildStatus(qt_("Unmanaged"), QColor(QStringLiteral("#57606a")));
	QToolButton * titleCloseButton = new QToolButton(titleBar);
	titleCloseButton->setObjectName(QStringLiteral("pdfCloseButton"));
	titleCloseButton->setAutoRaise(true);
	titleCloseButton->setIcon(style()->standardIcon(QStyle::SP_TitleBarCloseButton));
	titleCloseButton->setToolTip(qt_("Close PDF preview (Ctrl+Shift+G)"));
	titleCloseButton->setAccessibleName(titleCloseButton->toolTip());
	titleCloseButton->setFixedSize(22, 22);
	fullScreenButton_ = new QToolButton(titleBar);
	fullScreenButton_->setObjectName(QStringLiteral("pdfFullScreenButton"));
	fullScreenButton_->setAutoRaise(true);
	fullScreenButton_->setFixedSize(24, 22);
	updatePdfFullScreenButton();

	QWidget * widget = new QWidget(this);
	widget->setMinimumWidth(0);
	widget->setSizePolicy(QSizePolicy::Ignored, QSizePolicy::Preferred);
	QVBoxLayout * layout = new QVBoxLayout(widget);
	layout->setContentsMargins(0, 0, 0, 0);
	layout->setSpacing(0);
	layout->setSizeConstraint(QLayout::SetNoConstraint);
	auto labelToolButton = [](QToolButton * button, QString const & text) {
		button->setAutoRaise(true);
		button->setIconSize(QSize(16, 16));
		button->setFixedSize(PdfPreviewControlPanel::actionWidth, 24);
		button->setProperty("pdfPreviewAction", true);
		button->setText(text);
		button->setToolTip(text);
		button->setAccessibleName(text);
		button->setFocusPolicy(Qt::TabFocus);
		button->setToolButtonStyle(Qt::ToolButtonIconOnly);
	};
	buildButton_ = new QToolButton(titleBar);
	labelToolButton(buildButton_, qt_("Build PDF"));
	buildButton_->setIcon(style()->standardIcon(QStyle::SP_MediaPlay));
	buildButton_->setObjectName(QStringLiteral("pdfBuildButton"));
	saveButton_ = new QToolButton(titleBar);
	labelToolButton(saveButton_, qt_("Save"));
	saveButton_->setIcon(style()->standardIcon(QStyle::SP_DialogSaveButton));
	saveButton_->setObjectName(QStringLiteral("pdfSaveButton"));
	auto * fitButton = new PdfPreviewIconButton(PdfPreviewSymbol::FitWidth, titleBar);
	labelToolButton(fitButton, qt_("Fit width"));
	fitButton->setObjectName(QStringLiteral("pdfFitWidthButton"));
	auto * darkButton = new PdfPreviewIconButton(PdfPreviewSymbol::Moon, titleBar);
	labelToolButton(darkButton, qt_("Dark PDF"));
	darkButton->setObjectName(QStringLiteral("pdfDarkButton"));
	darkButton->setCheckable(true);
	openInReaderButton_ = new PdfPreviewIconButton(PdfPreviewSymbol::OpenInReader, titleBar);
	labelToolButton(openInReaderButton_, qt_("Open in PDF Reader"));
	openInReaderButton_->setObjectName(QStringLiteral("pdfOpenInReaderButton"));
	overleafSyncButton_ = new QToolButton(titleBar);
	GuiProjectDashboard::configureSyncButton(overleafSyncButton_,
		[this] { startOverleafSync(); });
	labelToolButton(overleafSyncButton_, overleafSyncButton_->text());
	overleafSyncButton_->setFixedWidth(PdfPreviewControlPanel::actionWidth);
	overleafSyncButton_->setIcon(style()->standardIcon(QStyle::SP_BrowserReload));
	overleafSyncButton_->setObjectName(QStringLiteral("pdfOverleafSync"));
	overleafAutoSyncButton_ = new PdfPreviewIconButton(PdfPreviewSymbol::Timer, titleBar);
	overleafAutoSyncButton_->setObjectName(QStringLiteral("pdfOverleafAutoSync"));
	overleafAutoSyncButton_->setAutoRaise(true);
	overleafAutoSyncButton_->setIconSize(QSize(16, 16));
	overleafAutoSyncButton_->setFixedHeight(24);
	overleafAutoSyncButton_->setSizePolicy(QSizePolicy::Fixed, QSizePolicy::Fixed);
	overleafAutoSyncButton_->setFocusPolicy(Qt::TabFocus);
	overleafAutoSyncButton_->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
	overleafAutoSyncButton_->setPopupMode(QToolButton::InstantPopup);
	auto * autoSyncMenu = new QMenu(overleafAutoSyncButton_);
	overleafAutoSyncButton_->setMenu(autoSyncMenu);
	overleafAutoSyncChoices_ = new QActionGroup(autoSyncMenu);
	std::array<std::pair<int, QString>, 5> const intervals{{
		{0, qt_("Off")}, {1, qt_("1 min")}, {10, qt_("10 min")},
		{30, qt_("30 min")}, {60, qt_("1 h")}
	}};
	for (auto const & [minutes, label] : intervals) {
		QAction * action = autoSyncMenu->addAction(label);
		action->setCheckable(true);
		action->setData(minutes);
		overleafAutoSyncChoices_->addAction(action);
	}
	connect(overleafAutoSyncChoices_, &QActionGroup::triggered, this, [this](QAction * choice) {
		int const minutes = choice->data().toInt();
		setOverleafAutoSyncInterval(minutes);
		if (overleafAutoSyncIntervalChanged_)
			overleafAutoSyncIntervalChanged_(minutes);
	});
	setOverleafAutoSyncInterval(0);
	modeCombo_ = new QComboBox(titleBar);
	modeCombo_->setObjectName(QStringLiteral("pdfBuildMode"));
	modeCombo_->addItem(qt_("Manual build"), QStringLiteral("manual"));
	modeCombo_->addItem(qt_("Build on save"), QStringLiteral("save"));
	modeCombo_->setToolTip(qt_("Build mode"));
	modeCombo_->setAccessibleName(modeCombo_->toolTip());
	modeCombo_->setMinimumWidth(80);
	modeCombo_->setMaximumWidth(108);
	engineCombo_ = new QComboBox(titleBar);
	engineCombo_->setObjectName(QStringLiteral("pdfCompiler"));
	engineCombo_->addItem(qt_("Default: %1").arg(compilerDisplayName(defaultEngine_)), QString());
	engineCombo_->addItem(QStringLiteral("pdfLaTeX"), QStringLiteral("pdflatex"));
	engineCombo_->addItem(QStringLiteral("XeLaTeX"), QStringLiteral("xelatex"));
	engineCombo_->addItem(QStringLiteral("LuaLaTeX"), QStringLiteral("lualatex"));
	engineCombo_->addItem(QStringLiteral("自适应"), QStringLiteral("adaptive"));
	engineCombo_->setMinimumWidth(104);
	engineCombo_->setMaximumWidth(142);
	engineCombo_->setToolTip(qt_("Preview compiler. Document default: %1. The selection only affects preview builds.")
		.arg(compilerDisplayName(defaultEngine_)));
	QWidget * footer = new QWidget(widget);
	footer->setObjectName(QStringLiteral("pdfPreviewFooter"));
	footer->setAttribute(Qt::WA_StyledBackground);
	footer->setStyleSheet(QStringLiteral("#pdfPreviewFooter { border-top: 1px solid palette(mid); }"));
	auto * footerLayout = new QHBoxLayout(footer);
	footerLayout->setContentsMargins(6, 3, 4, 3);
	footerLayout->setSpacing(8);
	footerLayout->addStretch();
	pageLabel_ = new QLabel(footer);
	pageLabel_->setObjectName(QStringLiteral("pdfPageLabel"));
	pageLabel_->setMinimumWidth(38);
	pageLabel_->setAlignment(Qt::AlignCenter);
	footerLayout->addWidget(pageLabel_);
	QWidget * zoomControl = new QWidget(footer);
	zoomControl->setObjectName(QStringLiteral("pdfZoomControl"));
	zoomControl->setSizePolicy(QSizePolicy::Fixed, QSizePolicy::Preferred);
	zoomControl->setStyleSheet(QStringLiteral(
		"QWidget#pdfZoomControl { border: 1px solid palette(mid); border-radius: 4px; background: palette(base); }"
		"QWidget#pdfZoomControl QToolButton { border: 0; border-radius: 0; min-width: 24px; min-height: 22px; padding: 0; }"
		"QWidget#pdfZoomControl QToolButton:hover { background: palette(midlight); }"
		"QWidget#pdfZoomControl QDoubleSpinBox { border: 0; border-left: 1px solid palette(mid); border-right: 1px solid palette(mid); background: transparent; padding: 0 3px; }"));
	QHBoxLayout * zoomLayout = new QHBoxLayout(zoomControl);
	zoomLayout->setContentsMargins(0, 0, 0, 0);
	zoomLayout->setSpacing(0);
	zoomSpin_ = new QDoubleSpinBox(zoomControl);
	zoomSpin_->setRange(25.0, 400.0);
	zoomSpin_->setValue(100.0);
	zoomSpin_->setDecimals(0);
	zoomSpin_->setSingleStep(10.0);
	zoomSpin_->setKeyboardTracking(false);
	zoomSpin_->setButtonSymbols(QAbstractSpinBox::NoButtons);
	zoomSpin_->setSuffix(QStringLiteral("%"));
	zoomSpin_->setToolTip(qt_("PDF zoom"));
	zoomSpin_->setFixedWidth(62);
	zoomOutButton_ = new QToolButton(zoomControl);
	zoomOutButton_->setText(QStringLiteral("-"));
	zoomOutButton_->setAutoRaise(true);
	zoomOutButton_->setToolTip(qt_("Zoom out"));
	zoomOutButton_->setFixedWidth(24);
	zoomInButton_ = new QToolButton(zoomControl);
	zoomInButton_->setText(QStringLiteral("+"));
	zoomInButton_->setAutoRaise(true);
	zoomInButton_->setToolTip(qt_("Zoom in"));
	zoomInButton_->setFixedWidth(24);
	zoomLayout->addWidget(zoomOutButton_);
	zoomLayout->addWidget(zoomSpin_);
	zoomLayout->addWidget(zoomInButton_);
	footerLayout->addWidget(zoomControl);
	titleBar->setGroups(
		{titleLabel, statusLabel_, buildButton_, saveButton_, overleafSyncButton_, darkButton,
			fitButton, openInReaderButton_, fullScreenButton_, titleCloseButton},
		{overleafAutoSyncButton_, modeCombo_, engineCombo_});
	setTitleBarWidget(titleBar);
	std::array<QWidget *, 14> const tabOrder{buildButton_, saveButton_, overleafSyncButton_, darkButton,
		fitButton, openInReaderButton_, fullScreenButton_, titleCloseButton, overleafAutoSyncButton_,
		modeCombo_, engineCombo_, zoomOutButton_, zoomSpin_, zoomInButton_};
	for (size_t i = 1; i < tabOrder.size(); ++i)
		setTabOrder(tabOrder[i - 1], tabOrder[i]);
	canvas_ = new PdfPreviewCanvas(widget);
	canvas_->setMinimumWidth(0);
	canvas_->setDocument(document_.get());
	canvas_->setDarkAppearanceChangedHandler([this, button = QPointer<PdfPreviewIconButton>(darkButton)](bool dark) {
		// Repaint the editors in this window without changing their buffers,
		// layout, cursor or scroll position. Hidden tabs repaint when shown.
		for (auto * area : guiView_.findChildren<GuiWorkArea *>())
			area->refreshGraphic();
		if (!button)
			return;
		button->setChecked(dark);
		button->setSymbol(dark ? PdfPreviewSymbol::Sun : PdfPreviewSymbol::Moon);
		button->setToolTip(dark ? qt_("Switch to light PDF preview") : qt_("Switch to dark PDF preview"));
		button->setAccessibleName(button->toolTip());
	});
	connect(darkButton, &QToolButton::clicked, canvas_, [canvas = canvas_](bool checked) {
		canvas->setDarkAppearance(checked);
	});
	canvas_->setInverseHandler([this](int page, QPointF point) {
		postEdit(page, point);
	});
	canvas_->setZoomChangedHandler([this](qreal zoom) {
		QSignalBlocker blocker(zoomSpin_);
		zoomSpin_->setValue(zoom * 100.0);
	});
	canvas_->setPageChangedHandler([this](int) { updatePageLabel(); });
	canvas_->setFirstPaintHandler([this](int page, qint64 renderMs) {
		performanceTrace(QStringLiteral("lyx.pdf_first_paint"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("revisionId"), revisionId_},
			{QStringLiteral("pdfPath"), pdfPath_},
			{QStringLiteral("page"), page + 1},
			{QStringLiteral("renderMs"), double(renderMs)},
			{QStringLiteral("state"), status_}
		});
	});
	layout->addWidget(canvas_, 1);
	layout->addWidget(footer);
	setWidget(widget);
	edgeControls_ = new QWidget(&parent);
	edgeControls_->setObjectName(QStringLiteral("pdfPreviewEdgeControls"));
	edgeControls_->setAttribute(Qt::WA_StyledBackground, true);
	edgeControls_->setFixedSize(30, 86);
	edgeControls_->setStyleSheet(QStringLiteral(
		"QWidget#pdfPreviewEdgeControls { background: #242831; border: 1px solid #59616d; border-radius: 15px; }"
		"QWidget#pdfPreviewEdgeControls QToolButton { border: 0; background: transparent; border-radius: 13px; }"
		"QWidget#pdfPreviewEdgeControls QToolButton:hover { background: #3b424d; }"));
	QVBoxLayout * edgeLayout = new QVBoxLayout(edgeControls_);
	edgeLayout->setContentsMargins(1, 1, 1, 1);
	edgeLayout->setSpacing(0);
	edgeSyncButton_ = new QToolButton(edgeControls_);
	edgeSyncButton_->setAutoRaise(true);
	edgeSyncButton_->setIcon(syncArrowIcon(false));
	edgeSyncButton_->setToolTip(qt_("Sync LyX cursor to PDF (Ctrl+Shift+J)"));
	edgeSyncButton_->setFixedSize(28, 28);
	edgeInverseButton_ = new QToolButton(edgeControls_);
	edgeInverseButton_->setObjectName(QStringLiteral("pdfPreviewInverseSync"));
	edgeInverseButton_->setAutoRaise(true);
	edgeInverseButton_->setIcon(syncArrowIcon(true));
	edgeInverseButton_->setAccessibleName(qt_("Sync PDF location to LyX"));
	edgeInverseButton_->setFixedSize(28, 28);
	edgeCloseButton_ = new QToolButton(edgeControls_);
	edgeCloseButton_->setAutoRaise(true);
	edgeCloseButton_->setIcon(style()->standardIcon(QStyle::SP_ArrowLeft));
	edgeCloseButton_->setToolTip(qt_("Close PDF preview (Ctrl+Shift+G)"));
	edgeCloseButton_->setFixedSize(28, 28);
	edgeLayout->addWidget(edgeSyncButton_);
	edgeLayout->addWidget(edgeInverseButton_);
	edgeLayout->addWidget(edgeCloseButton_);
	divider_ = new PdfPreviewDivider(parent, *this, *edgeControls_);
	connect(buildButton_, &QToolButton::clicked, this, &GuiPdfPreview::build);
	connect(saveButton_, &QToolButton::clicked, this, [this]() {
		if (activeBufferMatchesContext())
			dispatch(FuncRequest(LFUN_BUFFER_WRITE));
	});
	connect(fullScreenButton_, &QToolButton::clicked, this, &GuiPdfPreview::togglePdfFullScreen);
	connect(fitButton, &QToolButton::clicked, this, &GuiPdfPreview::fitWidth);
	connect(openInReaderButton_, &QToolButton::clicked, this, &GuiPdfPreview::openInReader);
	connect(modeCombo_, qOverload<int>(&QComboBox::currentIndexChanged),
	        this, &GuiPdfPreview::sendMode);
	connect(engineCombo_, qOverload<int>(&QComboBox::currentIndexChanged),
	        this, &GuiPdfPreview::sendCompiler);
	connect(zoomSpin_, qOverload<double>(&QDoubleSpinBox::valueChanged), this, &GuiPdfPreview::zoomChanged);
	connect(zoomOutButton_, &QToolButton::clicked, this, [this]() {
		zoomSpin_->setValue(adjacentZoomLevel(zoomSpin_->value(), -1));
	});
	connect(zoomInButton_, &QToolButton::clicked, this, [this]() {
		zoomSpin_->setValue(adjacentZoomLevel(zoomSpin_->value(), 1));
	});
	connect(edgeSyncButton_, &QToolButton::clicked, this, [this]() {
		dispatch(FuncRequest(LFUN_FORWARD_SEARCH));
	});
	connect(edgeInverseButton_, &QToolButton::clicked, this, [this]() {
		auto const location = canvas_->inverseLocation();
		if (location.page >= 0)
			postEdit(location.page, location.point);
	});
	connect(edgeCloseButton_, &QToolButton::clicked, this, &GuiPdfPreview::togglePreview);
	connect(titleCloseButton, &QToolButton::clicked, this, &GuiPdfPreview::togglePreview);
	QShortcut * toggleShortcut = new QShortcut(
		QKeySequence(QStringLiteral("Ctrl+Shift+G")), &guiView_);
	toggleShortcut->setContext(Qt::WindowShortcut);
	connect(toggleShortcut, &QShortcut::activated, this, &GuiPdfPreview::togglePreview);
	QShortcut * saveShortcut = new QShortcut(QKeySequence::Save, &guiView_);
	saveShortcut->setContext(Qt::WindowShortcut);
	connect(saveShortcut, &QShortcut::activated, this, [this]() {
		dispatch(FuncRequest(LFUN_BUFFER_WRITE));
	});
	connect(this, &QDockWidget::visibilityChanged, this, [this](bool) {
		QTimer::singleShot(0, this, [this]() {
			if (isHidden())
				suspendPdfFullScreen();
			else if (isVisible() && restoreFullScreenOnShow_ && splitLayout_.isEmpty())
				togglePdfFullScreen();
			updateEdgeControls();
		});
	});
	connect(this, &QDockWidget::topLevelChanged, this, [this](bool floating) {
		if (floating)
			QTimer::singleShot(0, this, &GuiPdfPreview::leavePdfFullScreen);
		updatePdfFullScreenButton();
	});
	connect(statusTimer_, &QTimer::timeout, this, &GuiPdfPreview::pollStatus);
	connect(&parent, &GuiView::bufferViewChanged, this, &GuiPdfPreview::onBufferViewChanged);
	guiView_.installEventFilter(this);
	installEventFilter(this);
	readContext();
	if (context_.valid) {
		overleafAutoSyncTimer_ = new QTimer(this);
		connect(overleafAutoSyncTimer_, &QTimer::timeout, this, &GuiPdfPreview::checkAutomaticOverleafSync);
		QString const key = QStringLiteral("overleaf-auto-sync/") + context_.projectId;
		auto configure = [this](int minutes) {
			if (minutes == 1 || minutes == 10 || minutes == 30 || minutes == 60)
				overleafAutoSyncTimer_->start(minutes * 60000);
			else
				overleafAutoSyncTimer_->stop();
		};
		int const minutes = QSettings().value(key, 0).toInt();
		setOverleafAutoSyncInterval(minutes);
		configure(minutes);
		setOverleafAutoSyncIntervalChangedHandler([this, key, configure](int interval) {
			QSettings().setValue(key, interval);
			overleafAutoSyncDeferred_ = false;
			configure(interval);
		});
	}
	updateControls();
	statusTimer_->start(1500);
	performanceTrace(QStringLiteral("lyx.preview_initialized"), QJsonObject{
		{QStringLiteral("projectId"), context_.projectId},
		{QStringLiteral("contextValid"), context_.valid},
		{QStringLiteral("pollIntervalMs"), 1500}
	});
	requestStatus();
	updateEdgeControls();
}

GuiPdfPreview::~GuiPdfPreview()
{
	statusTimer_->stop();
	canvas_->setDocument(nullptr);
	guiView_.removeEventFilter(this);
	removeEventFilter(this);
	delete edgeControls_;
	edgeControls_ = nullptr;
}

QColor GuiPdfPreview::graphicPaper() const
{
	return canvas_->graphicPaper();
}

QSize GuiPdfPreview::sizeHint() const
{
	// Dialog::prepareView uses this hint as a minimum. The controls wrap.
	return QSize(pdfPreviewMinimumWidth, DockView::sizeHint().height());
}

bool GuiPdfPreview::eventFilter(QObject * watched, QEvent * event)
{
	if ((watched == this || watched == &guiView_)
	    && (event->type() == QEvent::Resize
	        || event->type() == QEvent::Move
	        || event->type() == QEvent::Show
	        || event->type() == QEvent::Hide
	        || event->type() == QEvent::LayoutRequest)) {
		QTimer::singleShot(0, this, [this]() { updateEdgeControls(); });
	}
	return DockView::eventFilter(watched, event);
}

void GuiPdfPreview::resizeEvent(QResizeEvent * event)
{
	DockView::resizeEvent(event);
	updateEdgeControls();
}

void GuiPdfPreview::togglePreview()
{
	if (isVisible()) {
		suspendPdfFullScreen();
		hide();
		guiView_.activateWindow();
		guiView_.setFocus(Qt::ShortcutFocusReason);
	} else {
		show();
		raise();
	}
	QTimer::singleShot(0, this, [this]() { updateEdgeControls(); });
}

void GuiPdfPreview::togglePdfFullScreen()
{
	if (!splitLayout_.isEmpty()) {
		leavePdfFullScreen();
		return;
	}
	QWidget * editor = guiView_.centralWidget();
	if (isFloating() || isHidden() || !editor)
		return;

	restoreFullScreenOnShow_ = false;
	splitLayout_ = guiView_.saveState(0);
	editor->hide();
	for (QDockWidget * dock : guiView_.findChildren<QDockWidget *>(QString(), Qt::FindDirectChildrenOnly))
		if (dock != this && !dock->isFloating())
			dock->hide();
	updatePdfFullScreenButton();
	updateEdgeControls();
}

void GuiPdfPreview::suspendPdfFullScreen()
{
	if (splitLayout_.isEmpty())
		return;
	restoreFullScreenOnShow_ = true;
	leavePdfFullScreen();
}

void GuiPdfPreview::leavePdfFullScreen()
{
	if (splitLayout_.isEmpty())
		return;

	bool const hidden = isHidden();
	QByteArray normalLayout;
	normalLayout.swap(splitLayout_);
	if (QWidget * editor = guiView_.centralWidget())
		editor->show();
	guiView_.restoreState(normalLayout, 0);
	if (hidden)
		hide();
	updatePdfFullScreenButton();
	updateEdgeControls();
}

void GuiPdfPreview::updatePdfFullScreenButton()
{
	bool const fullScreen = !splitLayout_.isEmpty();
	fullScreenButton_->setIcon(QIcon::fromTheme(
		fullScreen ? QStringLiteral("view-restore") : QStringLiteral("view-fullscreen"),
		style()->standardIcon(fullScreen ? QStyle::SP_TitleBarNormalButton : QStyle::SP_TitleBarMaxButton)));
	QString const text = fullScreen ? qt_("Exit PDF full screen") : qt_("PDF full screen");
	fullScreenButton_->setToolTip(text);
	fullScreenButton_->setAccessibleName(text);
	fullScreenButton_->setEnabled(!isFloating());
}

void GuiPdfPreview::updateEdgeControls()
{
	if (!edgeControls_ || !edgeSyncButton_ || !edgeInverseButton_ || !edgeCloseButton_)
		return;
	if (divider_ && divider_->isDragging())
		return;
	if (!splitLayout_.isEmpty()) {
		edgeControls_->hide();
		return;
	}

	bool const expanded = isVisible();
	edgeSyncButton_->setVisible(expanded);
	edgeInverseButton_->setVisible(expanded);
	edgeCloseButton_->setIcon(style()->standardIcon(
		expanded ? QStyle::SP_ArrowRight : QStyle::SP_ArrowLeft));
	edgeCloseButton_->setToolTip(expanded
		? qt_("Collapse PDF preview (Ctrl+Shift+G)")
		: qt_("Expand PDF preview (Ctrl+Shift+G)"));
	edgeControls_->setFixedSize(30, expanded ? 86 : 30);

	QRect anchor;
	if (expanded) {
		anchor = geometry();
	} else if (QWidget * central = guiView_.centralWidget()) {
		anchor = central->geometry();
	} else {
		anchor = guiView_.contentsRect();
	}
	bool const leftDock = !isFloating() && guiView_.dockWidgetArea(this) == Qt::LeftDockWidgetArea;
	int const x = expanded
		? (leftDock ? anchor.right() + 1 : anchor.left()) - edgeControls_->width() / 2
		: anchor.right() - edgeControls_->width() + 1;
	int const y = anchor.top() + qMax(0, (anchor.height() - edgeControls_->height()) / 2);
	edgeControls_->move(qMax(0, x), qMax(0, y));
	edgeControls_->show();
	edgeControls_->raise();
}


void GuiPdfPreview::shutdownNativeLaunch()
{
	if (shutdownRequested_ || !context_.valid)
		return;

	shutdownRequested_ = true;
	statusTimer_->stop();
	retireBuild();
	++statusSequence_;
	++commandSequence_;

	if (settingsUpdatePending()) {
		// Wait for pending settings writes before releasing the native lease.
		QEventLoop settingsLoop;
		QTimer settingsTimeout;
		settingsTimeout.setSingleShot(true);
		connect(&settingsTimeout, &QTimer::timeout, &settingsLoop, &QEventLoop::quit);
		connect(network_, &QNetworkAccessManager::finished, &settingsLoop,
			[this, &settingsLoop](QNetworkReply *) {
				if (!settingsUpdatePending())
					settingsLoop.quit();
			}, Qt::QueuedConnection);
		settingsTimeout.start(500);
		settingsLoop.exec(QEventLoop::ExcludeUserInputEvents);
	}

	QNetworkRequest request = requestFor(endpoint(QStringLiteral("/close")),
	                                     context_.capability);
	QNetworkReply * reply = network_->sendCustomRequest(request, "DELETE");
	QEventLoop loop;
	QTimer timeout;
	timeout.setSingleShot(true);
	connect(reply, &QNetworkReply::finished, &loop, &QEventLoop::quit);
	connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
	timeout.start(500);
	loop.exec(QEventLoop::ExcludeUserInputEvents);
	if (reply->isRunning())
		reply->abort();
	reply->deleteLater();
	context_.capability.clear();
}

bool GuiPdfPreview::initialiseParams(std::string const & /*data*/)
{
	updateView();
	return true;
}

void GuiPdfPreview::updateView()
{
	updateState();
	requestStatus();
}

void GuiPdfPreview::readContext() {
	context_ = Context();
	QByteArray path = qgetenv("LYX_WORKBENCH_CONTEXT_FILE");
	if (path.isEmpty())
	{
		qunsetenv("LYX_WORKBENCH_CAPABILITY");
		qunsetenv("LYX_WORKBENCH_CONTEXT_FILE");
		return;
	}
	QFile file(QString::fromLocal8Bit(path));
	if (!file.open(QIODevice::ReadOnly)) {
		qunsetenv("LYX_WORKBENCH_CAPABILITY");
		qunsetenv("LYX_WORKBENCH_CONTEXT_FILE");
		return;
	}
	QJsonParseError error;
	QJsonDocument json = QJsonDocument::fromJson(file.readAll(), &error);
	if (error.error != QJsonParseError::NoError || !json.isObject()) {
		qunsetenv("LYX_WORKBENCH_CAPABILITY");
		qunsetenv("LYX_WORKBENCH_CONTEXT_FILE");
		return;
	}
	QJsonObject object = json.object();
	QString schema = object.value(QStringLiteral("schema")).toString();
	int schemaVersion = object.value(QStringLiteral("schemaVersion")).toInt(-1);
	QString baseUrl = object.value(QStringLiteral("baseUrl")).toString();
	QString projectId = object.value(QStringLiteral("projectId")).toString();
	QString launchId = object.value(QStringLiteral("launchId")).toString();
	QString canonical = object.value(QStringLiteral("canonicalLyxPath")).toString();
	if (!validContextSchema(schema) || schemaVersion != 1 || !validBaseUrl(baseUrl) || projectId.isEmpty() ||
		launchId.isEmpty() || canonical.isEmpty()) {
		qunsetenv("LYX_WORKBENCH_CAPABILITY");
		qunsetenv("LYX_WORKBENCH_CONTEXT_FILE");
		return;
	}
	QString capability = QString::fromLocal8Bit(qgetenv("LYX_WORKBENCH_CAPABILITY"));
	qunsetenv("LYX_WORKBENCH_CAPABILITY");
	qunsetenv("LYX_WORKBENCH_CONTEXT_FILE");
	if (capability.isEmpty())
		return;
	context_ = {true, baseUrl, projectId, launchId, capability, canonical};
	// Preserve the validated native-launch context for other in-process
	// Workbench clients after the one-shot launch variables are consumed.
	qputenv("LYX_WORKBENCH_BASE_URL", baseUrl.toUtf8());
	qputenv("LYX_WORKBENCH_LAUNCH_ID", launchId.toUtf8());
	qputenv("LYX_WORKBENCH_RUNTIME_CAPABILITY", capability.toUtf8());
	qputenv("LYX_MODEL_ASSIST_BASE_URL", baseUrl.toUtf8());
	qputenv("LYX_MODEL_ASSIST_LAUNCH_ID", launchId.toUtf8());
	qputenv("LYX_MODEL_ASSIST_CAPABILITY", capability.toUtf8());
}

QString GuiPdfPreview::endpoint(QString const & suffix) const {
	return context_.baseUrl + QStringLiteral("/api/native/launches/") + context_.launchId + suffix;
}

void GuiPdfPreview::sendRequest(QString const & method, QString const & suffix, QByteArray const & body,
	std::function<void(QByteArray const &, int)> done) {
	sendRequestUrl(method, QUrl(endpoint(suffix)), body, std::move(done));
}

void GuiPdfPreview::sendRequestUrl(QString const & method, QUrl const & url, QByteArray const & body,
	std::function<void(QByteArray const &, int)> done) {
	if (!context_.valid)
		return;
	QNetworkRequest request = requestFor(url.toString(), context_.capability);
	bool const statusPoll = method == QStringLiteral("GET") && url.path().endsWith(QStringLiteral("/status"));
	if (statusPoll || method == QStringLiteral("PATCH"))
		request.setTransferTimeout(5000);
	QNetworkReply * reply = method == QStringLiteral("GET") ? network_->get(request) :
		method == QStringLiteral("POST") ? network_->post(request, body) :
		network_->sendCustomRequest(request, method.toUtf8(), body);
	// Bound the full poll as well as inactivity, including time queued for a socket.
	if (statusPoll)
		QTimer::singleShot(5000, reply, [reply] {
			if (reply->isRunning())
				reply->abort();
		});
	connect(reply, &QNetworkReply::finished, this, [reply, done, statusPoll]() {
		QByteArray const bytes = reply->isReadable() ? reply->readAll() : QByteArray();
		int const status = statusPoll && reply->error() != QNetworkReply::NoError
			? 0 : reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
		reply->deleteLater();
		// A completion can navigate/close its owner; do not touch its reply
		// or network manager after invoking application code.
		done(bytes, status);
	});
}

void GuiPdfPreview::requestStatus() {
	if (shutdownRequested_)
		return;
	if (!context_.valid) {
		setState(QStringLiteral("unmanaged"));
		return;
	}
	// Repeated saves or view updates must not invalidate every response
	// faster than it arrives. Coalesce them into one follow-up poll.
	if (statusInFlight_) {
		statusRefreshPending_ = true;
		return;
	}
	statusInFlight_ = true;
	quint64 const sequence = ++statusSequence_;
	qint64 const requestedAt = QDateTime::currentMSecsSinceEpoch();
	performanceTrace(QStringLiteral("lyx.status_requested"), QJsonObject{
		{QStringLiteral("projectId"), context_.projectId},
		{QStringLiteral("sequence"), double(sequence)},
		{QStringLiteral("state"), status_}
	});
	sendRequest(QStringLiteral("GET"), QStringLiteral("/status"), QByteArray(), [this, sequence, requestedAt](QByteArray const & bytes, int httpStatus) {
		performanceTrace(QStringLiteral("lyx.status_received"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("sequence"), double(sequence)},
			{QStringLiteral("httpStatus"), httpStatus},
			{QStringLiteral("durationMs"), double(QDateTime::currentMSecsSinceEpoch() - requestedAt)}
		});
		if (sequence != statusSequence_) {
			performanceTrace(QStringLiteral("lyx.status_discarded"), QJsonObject{
				{QStringLiteral("projectId"), context_.projectId},
				{QStringLiteral("sequence"), double(sequence)}
			});
			return;
		}
		statusInFlight_ = false;
		if (std::exchange(statusRefreshPending_, false))
			QTimer::singleShot(0, this, &GuiPdfPreview::pollStatus);
		overleafStatusAvailable_ = false;
		QJsonDocument json = QJsonDocument::fromJson(bytes);
		QJsonObject object = json.object();
		QJsonObject buildObject = object.value(QStringLiteral("build")).toObject();
		QString const buildState = buildObject.value(QStringLiteral("status")).toString();
		if (httpStatus < 200 || httpStatus >= 300 || buildState.isEmpty()) {
			if (buildReply_ && sequence > buildStatusFloor_
			    && buildWatch_.observe({}, false, buildWatch_.elapsed()) == PdfBuildWatch::Unreachable)
				retireBuild();
			building_ = buildReply_ != nullptr;
			generationError_ = QStringLiteral("Workbench status unavailable. Retrying…");
			setState(QStringLiteral("failed"));
			return;
		}
		QJsonValue const overleafSync = object.value(QStringLiteral("overleafSyncAvailable"));
		overleafStatusAvailable_ = overleafSync.isBool();
		overleafSyncAvailable_ = overleafSync.toBool();
		QString serverMode = object.value(QStringLiteral("mode")).toString();
		if (serverMode == QStringLiteral("manual") || serverMode == QStringLiteral("save")) {
			statusHydrated_ = true;
			if (!modeUpdatePending_) {
				QSignalBlocker modeBlocker(modeCombo_);
				mode_ = confirmedMode_ = serverMode;
				int const modeIndex = modeCombo_->findData(mode_);
				if (modeIndex >= 0)
					modeCombo_->setCurrentIndex(modeIndex);
			}
		}
		QString const serverDefaultEngine = object.value(QStringLiteral("defaultEngine")).toString();
		if (serverDefaultEngine == QStringLiteral("pdflatex")
		    || serverDefaultEngine == QStringLiteral("xelatex")
		    || serverDefaultEngine == QStringLiteral("lualatex")) {
			QString selectedOverride = object.value(QStringLiteral("previewEngine")).toString();
			adaptiveSupported_ = object.value(QStringLiteral("availableEngines")).toArray()
				.contains(QStringLiteral("adaptive"));
			if (QSettings().value(adaptiveSettingsKey(), false).toBool())
				selectedOverride = QStringLiteral("adaptive");
			QSignalBlocker engineBlocker(engineCombo_);
			defaultEngine_ = serverDefaultEngine;
			engineCombo_->setItemText(0, qt_("Default: %1").arg(compilerDisplayName(defaultEngine_)));
			if (!compilerUpdatePending_) {
				confirmedEngineOverride_ = selectedOverride;
				int const engineIndex = engineCombo_->findData(selectedOverride);
				engineCombo_->setCurrentIndex(engineIndex >= 0 ? engineIndex : 0);
			}
		}
		serverBuildState_ = buildState;
		QString const completedAt = buildObject.value(QStringLiteral("completedAt")).toString();
		QJsonObject generation = object.value(QStringLiteral("lastSuccessfulGeneration")).toObject();
		QString const incomingRevision = generation.value(QStringLiteral("revisionId")).toString();
		bool const newOutcome = (!completedAt.isEmpty() && completedAt != lastBuildCompletedAt_)
			|| (!incomingRevision.isEmpty() && incomingRevision != lastServerRevision_);
		lastBuildCompletedAt_ = completedAt;
		lastServerRevision_ = incomingRevision;
		QByteArray retry;
		if (newOutcome || PdfBuildWatch::busy(buildState))
			buildError_.clear();
		if (buildReply_ && sequence > buildStatusFloor_) {
			auto const result = buildWatch_.observe(buildState, newOutcome, buildWatch_.elapsed());
			if (result != PdfBuildWatch::Waiting) {
				if (result == PdfBuildWatch::Unacknowledged) {
					if (!saveBuildPending_)
						retry = retryPayload_;
					buildError_ = QStringLiteral("Workbench did not confirm the build. Try building again.");
				}
				performanceTrace(QStringLiteral("lyx.build_reconciled"), QJsonObject{
					{QStringLiteral("serverState"), buildState},
					{QStringLiteral("elapsedMs"), double(buildWatch_.elapsed())},
					{QStringLiteral("newOutcome"), newOutcome},
					{QStringLiteral("deferredSave"), saveBuildPending_}
				});
				retireBuild();
			}
		}
		building_ = buildReply_ || PdfBuildWatch::busy(buildState);
		generationError_ = buildObject.value(QStringLiteral("message")).toString();
		if (!buildError_.isEmpty())
			generationError_ = buildError_;
		if (!modeError_.isEmpty())
			generationError_ = modeError_;
		if (!compilerError_.isEmpty())
			generationError_ = compilerError_;
		if ((buildState == QStringLiteral("failed") || buildState == QStringLiteral("blocked"))
		    && generationError_.isEmpty())
			generationError_ = QStringLiteral("Build failed");
		QString serverCanonicalDigest = object.value(QStringLiteral("canonicalDigest")).toString();
		if (!serverCanonicalDigest.isEmpty())
			canonicalDigest_ = serverCanonicalDigest;
		QString const renderedEngine = generation.value(QStringLiteral("engine")).toString();
		QString compilerTip = qt_("Preview compiler. Document default: %1. The selection only affects preview builds.")
			.arg(compilerDisplayName(defaultEngine_));
		if (!renderedEngine.isEmpty())
			compilerTip += qt_(" Current PDF: %1.").arg(compilerDisplayName(renderedEngine));
		if (engineCombo_->currentData() == QStringLiteral("adaptive"))
			compilerTip += QStringLiteral("\n自适应：英文使用 pdfLaTeX，中文等 Unicode 正文按模板选用 LuaLaTeX 或 XeLaTeX。忽略注释。");
		engineCombo_->setToolTip(compilerTip);
		if (!generation.isEmpty()) {
			QString generationPath = generation.value(QStringLiteral("pdfPath")).toString();
			QString const & generationRevision = incomingRevision;
			serverGenerationDigest_ = generation.value(QStringLiteral("sourceDigest")).toString();
			// Export-only generations have no PDF. Never associate their
			// revision or source metadata with the previously displayed PDF.
			bool usable = !generationPath.isEmpty() && generationPath == pdfPath_;
			if (!generationPath.isEmpty() && generationPath != pdfPath_ && QFileInfo::exists(generationPath)) {
				QString oldPath = pdfPath_;
				loadPdf(generationPath, generationRevision);
				usable = pdfPath_ == generationPath;
				if (!usable) {
					pdfPath_ = oldPath;
					generationError_ = QStringLiteral("PDF load failed");
				}
			}
			synctexAvailable_ = usable && !generationPath.isEmpty()
				&& !generation.value(QStringLiteral("synctexPath")).toString().isEmpty();
			if (usable) {
				revisionId_ = generationRevision;
				sourceDigest_ = serverGenerationDigest_;
				rootTexFile_ = generation.value(QStringLiteral("rootTexFile")).toString();
				sourceSnapshot_ = generation.value(QStringLiteral("sourceSnapshot")).toBool(false);
				sourceSnapshotDigest_ = generation.value(QStringLiteral("sourceSnapshotDigest")).toString();
			}
		} else {
			serverGenerationDigest_.clear();
			synctexAvailable_ = false;
		}
		if (serverBuildState_ == QStringLiteral("ready")
		    && !serverGenerationDigest_.isEmpty()
		    && serverGenerationDigest_ == canonicalDigest_
		    && (pdfPath_.isEmpty() || sourceDigest_ != serverGenerationDigest_)
		    && generationError_.isEmpty()) {
			generationError_ = QStringLiteral("Successful build PDF is unavailable");
		}
		performanceTrace(QStringLiteral("lyx.status_applied"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("sequence"), double(sequence)},
			{QStringLiteral("buildState"), serverBuildState_},
			{QStringLiteral("canonicalDigest"), canonicalDigest_},
			{QStringLiteral("generationDigest"), serverGenerationDigest_},
			{QStringLiteral("loadedDigest"), sourceDigest_},
			{QStringLiteral("revisionId"), revisionId_}
		});
		// A newer save always supersedes a retry, including an unsaved snapshot.
		if (!retry.isEmpty() && !saveBuildPending_ && !overleafAutoSyncChecking_
		    && canRequestBuild() && activeBufferMatchesContext()) {
			postBuild(retry, false);
			return;
		}
		updateState();
		if (saveBuildPending_ && !overleafAutoSyncChecking_ && canRequestBuild()) {
			saveBuildPending_ = false;
			performanceTrace(QStringLiteral("lyx.save_build_dispatched"), QJsonObject{
				{QStringLiteral("projectId"), context_.projectId},
				{QStringLiteral("deferred"), true}
			});
			requestBuild(QStringLiteral("save"));
		}
	});
}

void GuiPdfPreview::build() { requestBuild(QStringLiteral("manual")); }

void GuiPdfPreview::requestBuild(QString const & trigger) {
	if (!canRequestBuild())
		return;
	bool const savedBuild = trigger == QStringLiteral("save");
	if (!savedBuild && canonicalDigest_.isEmpty()) {
		generationError_ = QStringLiteral("Missing canonical digest");
		setState(QStringLiteral("failed"));
		return;
	}
	QJsonObject body;
	body.insert(QStringLiteral("trigger"), trigger);
	if (!savedBuild)
		body.insert(QStringLiteral("expectedDigest"), canonicalDigest_);
	QString engineOverride = engineCombo_->currentData().toString();
	bool const useSnapshot = !savedBuild && canonicalBufferUnsaved();
	bool const localChoice = !adaptiveSupported_ && engineOverride == QStringLiteral("adaptive");
	QByteArray source;
	QString rootTexFile;
	if (useSnapshot || localChoice) {
		if (!guiView_.managedPreviewSource(source, rootTexFile) || source.isEmpty()) {
			generationError_ = QStringLiteral("Unable to export LyX buffer for preview");
			setState(QStringLiteral("failed"));
			return;
		}
	}
	if (localChoice)
		engineOverride = previewLanguage(source).needsXeLaTeX
			? QStringLiteral("xelatex") : QStringLiteral("pdflatex");
	if (!engineOverride.isEmpty())
		body.insert(QStringLiteral("engine"), engineOverride);
	if (useSnapshot) {
		QJsonObject snapshot;
		snapshot.insert(QStringLiteral("encoding"), QStringLiteral("base64"));
		snapshot.insert(QStringLiteral("rootTexFile"), rootTexFile);
		snapshot.insert(QStringLiteral("contentBase64"), QString::fromLatin1(source.toBase64()));
		body.insert(QStringLiteral("sourceSnapshot"), snapshot);
	}
	postBuild(QJsonDocument(body).toJson(QJsonDocument::Compact), true);
}

void GuiPdfPreview::retireBuild() {
	// abort() can emit finished synchronously. Detach before cancelling.
	auto * reply = std::exchange(buildReply_, nullptr);
	retryPayload_.clear();
	if (reply && reply->isRunning())
		reply->abort();
}

void GuiPdfPreview::postBuild(QByteArray const & payload, bool allowRetry) {
	++commandSequence_; // Invalidate old SyncTeX results, not the build reply.
	buildStatusFloor_ = statusSequence_;
	buildWatch_.start();
	retryPayload_ = allowRetry ? payload : QByteArray();
	buildError_.clear();
	building_ = true;
	generationError_.clear();
	setState(QStringLiteral("compiling"));
	// Use an independent loopback connection so a stalled upload cannot
	// block status probes, or poison the connection used by a retry.
	auto * transport = new QNetworkAccessManager(this);
	QNetworkRequest request = requestFor(endpoint(QStringLiteral("/build")), context_.capability);
	request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
	auto * reply = transport->post(request, payload);
	buildReply_ = reply;
	performanceTrace(QStringLiteral("lyx.build_sent"), QJsonObject{
		{QStringLiteral("bytes"), double(payload.size())}, {QStringLiteral("retry"), !allowRetry}
	});
	connect(reply, &QNetworkReply::finished, this, [this, reply, transport]() {
		transport->deleteLater();
		if (reply != buildReply_ || shutdownRequested_)
			return;
		int const status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
		buildReply_ = nullptr;
		retryPayload_.clear();
		building_ = false;
		if (status < 200 || status >= 300 || reply->error() != QNetworkReply::NoError) {
			buildError_ = status ? QStringLiteral("Build request failed (HTTP %1)").arg(status)
				: QStringLiteral("Workbench connection lost. Check the preview and retry.");
			generationError_ = buildError_;
		}
		updateState();
		requestStatus();
	});
}

void GuiPdfPreview::fitWidth() { canvas_->setFitWidth(); }
void GuiPdfPreview::zoomChanged(double value) { canvas_->setZoom(value / 100.0); }

void GuiPdfPreview::openInReader()
{
	if (shutdownRequested_ || pdfPath_.isEmpty())
		return;
	QFileInfo const pdf(pdfPath_);
	if (!pdf.isFile() || !pdf.isReadable()) {
		guiView_.message(qstring_to_ucs4(qt_("The preview PDF is no longer available.")));
		return;
	}

#ifdef Q_OS_WIN
	QDir const bin(QCoreApplication::applicationDirPath());
	QFileInfo const reader(QDir::cleanPath(bin.absoluteFilePath(
		QStringLiteral("../../pdf-reader/dist/SuperLyXPdfReader.exe"))));
	if (reader.isFile()) {
		QProcess process;
		QProcessEnvironment environment = QProcessEnvironment::systemEnvironment();
		environment.remove(QStringLiteral("LYX_WORKBENCH_RUNTIME_CAPABILITY"));
		environment.remove(QStringLiteral("LYX_MODEL_ASSIST_CAPABILITY"));
		process.setProcessEnvironment(environment);
		process.setProgram(reader.absoluteFilePath());
		process.setArguments({pdf.absoluteFilePath()});
		process.setWorkingDirectory(reader.absolutePath());
		if (process.startDetached())
			return;
	}
#endif
	if (!QDesktopServices::openUrl(QUrl::fromLocalFile(pdf.absoluteFilePath())))
		guiView_.message(qstring_to_ucs4(qt_("Could not open the preview PDF in a reader.")));
}

void GuiPdfPreview::sendMode() {
	if (!statusHydrated_ || modeUpdatePending_ || shutdownRequested_)
		return;
	QString const requestedMode = modeCombo_->currentData().toString();
	mode_ = requestedMode;
	modeUpdatePending_ = true;
	updateControls();
	QJsonObject body;
	body.insert(QStringLiteral("mode"), mode_);
	sendRequest(QStringLiteral("PATCH"), QStringLiteral("/mode"), QJsonDocument(body).toJson(QJsonDocument::Compact),
		[this, requestedMode](QByteArray const &, int status) {
			modeUpdatePending_ = false;
			if (shutdownRequested_)
				return;
			if (status >= 200 && status < 300) {
				confirmedMode_ = requestedMode;
				modeError_.clear();
				requestStatus();
				updateControls();
				return;
			}
			modeError_ = QStringLiteral("Mode update failed");
			{
				QSignalBlocker modeBlocker(modeCombo_);
				mode_ = confirmedMode_;
				int const modeIndex = modeCombo_->findData(mode_);
				if (modeIndex >= 0)
					modeCombo_->setCurrentIndex(modeIndex);
			}
			generationError_ = modeError_;
			setState(QStringLiteral("failed"));
			requestStatus();
		});
}

QString GuiPdfPreview::adaptiveSettingsKey() const
{
	return QStringLiteral("preview/adaptive/") + context_.projectId;
}

void GuiPdfPreview::sendCompiler() {
	if (!statusHydrated_ || compilerUpdatePending_ || shutdownRequested_)
		return;
	QString const requestedEngine = engineCombo_->currentData().toString();
	// The detached service may outlive an editor update. Old services only
	// accept concrete engine names, so keep the choice locally in that case.
	if (!adaptiveSupported_ && requestedEngine == QStringLiteral("adaptive")) {
		QSettings().setValue(adaptiveSettingsKey(), true);
		confirmedEngineOverride_ = requestedEngine;
		compilerError_.clear();
		requestStatus();
		return;
	}
	compilerUpdatePending_ = true;
	updateControls();
	QJsonObject body;
	body.insert(QStringLiteral("engine"), requestedEngine);
	sendRequest(QStringLiteral("PATCH"), QStringLiteral("/compiler"),
		QJsonDocument(body).toJson(QJsonDocument::Compact),
		[this, requestedEngine](QByteArray const &, int status) {
			compilerUpdatePending_ = false;
			if (shutdownRequested_)
				return;
			if (status >= 200 && status < 300) {
				confirmedEngineOverride_ = requestedEngine;
				QSettings().remove(adaptiveSettingsKey());
				compilerError_.clear();
				requestStatus();
				updateControls();
				return;
			}
			compilerError_ = QStringLiteral("Preview compiler update failed");
			{
				QSignalBlocker engineBlocker(engineCombo_);
				int const engineIndex = engineCombo_->findData(confirmedEngineOverride_);
				engineCombo_->setCurrentIndex(engineIndex >= 0 ? engineIndex : 0);
			}
			generationError_ = compilerError_;
			setState(QStringLiteral("failed"));
			requestStatus();
		});
}

void GuiPdfPreview::pollStatus() {
	if (!statusInFlight_)
		requestStatus();
}

void GuiPdfPreview::loadPdf(QString const & path, QString const & revisionId) {
	QElapsedTimer loadTimer;
	loadTimer.start();
	performanceTrace(QStringLiteral("lyx.pdf_load_started"), QJsonObject{
		{QStringLiteral("projectId"), context_.projectId},
		{QStringLiteral("revisionId"), revisionId},
		{QStringLiteral("pdfPath"), path}
	});
	std::unique_ptr<QPdfDocument> candidate(new QPdfDocument);
	if (candidate->load(path) != QPdfDocument::Error::None) {
		performanceTrace(QStringLiteral("lyx.pdf_load_failed"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("revisionId"), revisionId},
			{QStringLiteral("durationMs"), double(loadTimer.elapsed())}
		});
		generationError_ = QStringLiteral("PDF load failed");
		updateState();
		return;
	}
	document_.swap(candidate);
	pdfPath_ = path;
	revisionId_ = revisionId;
	canvas_->setDocument(document_.get(), path);
	updatePageLabel();
	performanceTrace(QStringLiteral("lyx.pdf_load_completed"), QJsonObject{
		{QStringLiteral("projectId"), context_.projectId},
		{QStringLiteral("revisionId"), revisionId_},
		{QStringLiteral("durationMs"), double(loadTimer.elapsed())},
		{QStringLiteral("pageCount"), document_->pageCount()}
	});
}

void GuiPdfPreview::updateState() {
	if (!context_.valid) { setState(QStringLiteral("unmanaged")); return; }
	if (building_) { setState(QStringLiteral("compiling")); return; }
	if (!generationError_.isEmpty()) { setState(QStringLiteral("failed")); return; }
	BufferView const * view = guiView_.documentBufferView();
	if (activeBufferMatchesContext() && view && !view->buffer().isClean()) {
		setState(sourceSnapshot_ && !building_ ? QStringLiteral("live") : QStringLiteral("unsaved"));
		return;
	}
	bool const serverCurrent = serverBuildState_ == QStringLiteral("ready")
		&& !serverGenerationDigest_.isEmpty()
		&& serverGenerationDigest_ == canonicalDigest_;
	bool const loadedCurrent = !pdfPath_.isEmpty() && sourceDigest_ == serverGenerationDigest_;
	setState(serverCurrent && loadedCurrent
		? QStringLiteral("current") : QStringLiteral("outdated"));
}

void GuiPdfPreview::setState(QString const & state) {
	if (state != status_) {
		performanceTrace(QStringLiteral("lyx.preview_state_changed"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("fromState"), status_},
			{QStringLiteral("state"), state},
			{QStringLiteral("buildState"), serverBuildState_},
			{QStringLiteral("canonicalDigest"), canonicalDigest_},
			{QStringLiteral("generationDigest"), serverGenerationDigest_},
			{QStringLiteral("loadedDigest"), sourceDigest_}
		});
	}
	status_ = state;
	QString const label = state == QStringLiteral("failed") && !pdfPath_.isEmpty()
		? qt_("Failed (old PDF)") : state.left(1).toUpper() + state.mid(1);
	QString background = QStringLiteral("#57606a");
	if (state == QStringLiteral("current") || state == QStringLiteral("live"))
		background = QStringLiteral("#238636");
	else if (state == QStringLiteral("compiling"))
		background = QStringLiteral("#1f6feb");
	else if (state == QStringLiteral("unsaved") || state == QStringLiteral("outdated"))
		background = QStringLiteral("#9e6a03");
	else if (state == QStringLiteral("failed"))
		background = QStringLiteral("#da3633");
	statusLabel_->setBuildStatus(label, QColor(background));
	updateControls();
}

void GuiPdfPreview::updatePageLabel() {
	int const pageCount = canvas_->pageCount();
	pageLabel_->setText(pageCount > 0
		? QStringLiteral("%1 / %2").arg(canvas_->page() + 1).arg(pageCount) : QString());
}

void GuiPdfPreview::showSyncTeXStatus(QString const & message)
{
	pageLabel_->setToolTip(message);
	guiView_.message(qstring_to_ucs4(message));
}

bool GuiPdfPreview::canRequestBuild() const {
	return context_.valid && statusHydrated_ && !building_
		&& !settingsUpdatePending() && !shutdownRequested_ && !overleafSyncLock_ && liveOverleafSyncId_.isEmpty();
}

QString GuiPdfPreview::overleafSyncBlocker(bool checkDisk) const {
	if (!context_.valid || shutdownRequested_ || !overleafStatusAvailable_)
		return qt_("Overleaf sync status is unavailable from Workbench.");
	if (overleafSyncLock_ || !liveOverleafSyncId_.isEmpty())
		return qt_("This document is syncing with Overleaf.");
	if (!overleafSyncAvailable_)
		return qt_("Configure Overleaf for this project in the project dashboard.");
	if (!activeBufferMatchesContext())
		return qt_("Switch to the project's main LyX document to sync with Overleaf.");
	Buffer const & buffer = guiView_.documentBufferView()->buffer();
	if (buffer.managedSyncInProgress())
		return qt_("This document is syncing with Overleaf.");
	if (checkDisk)
		buffer.fileName().refresh();
	if (buffer.notifiesExternalModification()
	    || (checkDisk && (!buffer.fileName().isReadableFile() || buffer.isChecksumModified())))
		return qt_("The main LyX document has changed on disk. Reload it before syncing with Overleaf.");
	return QString();
}

bool GuiPdfPreview::managesOverleafDocument(QString const & path) const
{
	return context_.valid && !path.isEmpty() && !context_.canonicalLyxPath.isEmpty()
		&& QDir::cleanPath(QDir::fromNativeSeparators(path))
			== QDir::cleanPath(QDir::fromNativeSeparators(context_.canonicalLyxPath));
}

QJsonObject GuiPdfPreview::liveOverleafSync(QJsonObject const & request)
{
	QString const documentId = request.value(QStringLiteral("document")).toString();
	QString const path = request.value(QStringLiteral("expectedDocumentPath")).toString();
	QString const requestId = request.value(QStringLiteral("requestId")).toString().toLower();
	QUuid const uuid(requestId);
	if (uuid.isNull() || uuid.toString(QUuid::WithoutBraces) != requestId)
		return liveSyncFailure(QStringLiteral("invalid-request-id"), qt_("Provide a nonzero request UUID."));
	auto const existing = liveOverleafSyncs_.constFind(requestId);
	bool const known = existing != liveOverleafSyncs_.constEnd();
	bool const sameDocument = known && existing->documentId == documentId && existing->path == path;
	if (request.value(QStringLiteral("op")) == QStringLiteral("sync_overleaf_status")) {
		return sameDocument ? existing->result : liveSyncFailure(QStringLiteral("unknown-sync-request"),
			qt_("This synchronization request does not belong to the open document."));
	}
	if (!request.value(QStringLiteral("userAuthorized")).toBool())
		return liveSyncFailure(QStringLiteral("confirmation-required"), qt_("Overleaf sync requires explicit user authorization."));
	QString const direction = request.value(QStringLiteral("direction")).toString();
	if (direction != QStringLiteral("bidirectional") && direction != QStringLiteral("pull") && direction != QStringLiteral("push"))
		return liveSyncFailure(QStringLiteral("invalid-direction"), qt_("Select bidirectional, pull, or push."));
	if (known) {
		if (sameDocument && existing->direction == direction)
			return existing->result;
		return liveSyncFailure(QStringLiteral("request-id-conflict"), qt_("This synchronization request UUID was already used with different arguments."));
	}
	if (!liveOverleafSyncId_.isEmpty())
		return liveSyncFailure(QStringLiteral("sync-in-progress"), qt_("This document is already syncing with Overleaf."));
	QString const blocker = overleafSyncBlocker(true);
	if (!blocker.isEmpty())
		return liveSyncFailure(QStringLiteral("sync-blocked"), blocker);
	QJsonObject const active = live::documentRequest(guiView_, {{QStringLiteral("op"), QStringLiteral("document")}})
		.value(QStringLiteral("document")).toObject();
	if (active.value(QStringLiteral("id")).toString() != documentId || active.value(QStringLiteral("path")).toString() != path)
		return liveSyncFailure(QStringLiteral("document-path-changed"), qt_("Keep the authorized main document active in its Workbench window."));
	Buffer & buffer = guiView_.documentBufferView()->buffer();
	if (!buffer.isClean())
		return liveSyncFailure(QStringLiteral("sync-blocked"), qt_("Save the LyX document before syncing with Overleaf."));
	if (buffer.isReadonly())
		return liveSyncFailure(QStringLiteral("read_only"), qt_("The main LyX document is read-only."));
	QString const languageError = syncLanguageError();
	if (!languageError.isEmpty())
		return liveSyncFailure(QStringLiteral("sync-blocked"), languageError);
	QString const expectedDiskSha256 = fileSha256(path);
	if (expectedDiskSha256.isEmpty() || !buffer.fileName().exists() || buffer.isChecksumModified())
		return liveSyncFailure(QStringLiteral("disk-changed"), qt_("The saved LyX document changed or could not be read."));

	QJsonObject const running{{QStringLiteral("ok"), true}, {QStringLiteral("status"), QStringLiteral("running")},
		{QStringLiteral("direction"), direction}, {QStringLiteral("requestId"), requestId}};
	liveOverleafSyncs_.insert(requestId, LiveSync{documentId, path, direction, running});
	liveOverleafSyncId_ = requestId;
	liveOverleafSyncLock_ = buffer.lockForManagedSync();
	updateControls();
	QJsonObject const body{{QStringLiteral("userAuthorized"), true}, {QStringLiteral("direction"), direction},
		{QStringLiteral("requestId"), requestId}, {QStringLiteral("expectedDiskSha256"), expectedDiskSha256}};
	QByteArray const payload = QJsonDocument(body).toJson(QJsonDocument::Compact);
	QNetworkRequest http = requestFor(endpoint(QStringLiteral("/live-sync")), context_.capability);
	http.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
	http.setAttribute(QNetworkRequest::DoNotBufferUploadDataAttribute, true);
	http.setHeader(QNetworkRequest::ContentLengthHeader, qint64(payload.size()));
	auto * upload = new LiveSyncUpload(payload);
	QNetworkReply * reply = network_->post(http, upload);
	upload->setParent(reply);
	connect(reply, &QNetworkReply::finished, this, [this, reply, requestId]() {
		QByteArray const bytes = reply->read(16385);
		int const status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
		reply->deleteLater();
		finishLiveOverleafSync(requestId, bytes, status);
	});
	return running;
}

void GuiPdfPreview::finishLiveOverleafSync(QString const & requestId, QByteArray const & bytes, int httpStatus)
{
	LiveSync const sync = liveOverleafSyncs_.value(requestId);
	QJsonObject const response = bytes.size() <= 16384 ? QJsonDocument::fromJson(bytes).object() : QJsonObject();
	QString const status = response.value(QStringLiteral("status")).toString();
	QStringList const terminalStatuses{QStringLiteral("published"), QStringLiteral("updated"),
		QStringLiteral("latest"), QStringLiteral("review-required"), QStringLiteral("partial-success"), QStringLiteral("blocked")};
	QJsonObject result;
	if (httpStatus == 200 && response.value(QStringLiteral("ok")).toBool() && terminalStatuses.contains(status)
	    && response.value(QStringLiteral("requestId")).toString() == requestId
	    && response.value(QStringLiteral("direction")).toString() == sync.direction
	    && response.value(QStringLiteral("localUpdated")).isBool()) {
		result = {{QStringLiteral("ok"), true}, {QStringLiteral("status"), status},
			{QStringLiteral("localUpdated"), response.value(QStringLiteral("localUpdated"))}};
		copyLiveSyncFields(result, response);
	} else if (httpStatus >= 400 && httpStatus < 500) {
		result = liveSyncFailure(liveSyncErrorCode(response.value(QStringLiteral("error")).toObject()),
			qt_("Workbench rejected the Overleaf synchronization request."));
	} else {
		result = liveSyncFailure(QStringLiteral("sync-result-unavailable"),
			qt_("Check this request in Workbench before starting another synchronization."));
	}
	result.insert(QStringLiteral("requestId"), requestId);
	result.insert(QStringLiteral("direction"), sync.direction);

	support::FileName const path(fromqstr(sync.path));
	QPointer<GuiPdfPreview> const preview(this);
	if (result.value(QStringLiteral("localUpdated")).toBool()) {
		QString const digest = result.value(QStringLiteral("canonicalDigest")).toString();
		Buffer * const synced = theBufferList().getBuffer(path);
		bool const reloaded = !shutdownRequested_ && synced
			&& guiView_.adoptManagedSyncDocument(*synced, digest);
		if (!preview)
			return;
		result.insert(QStringLiteral("reloaded"), reloaded);
		if (!reloaded) {
			result.insert(QStringLiteral("reloadRequired"), true);
			guiView_.message(qstring_to_ucs4(qt_("Reload the project's main LyX document to view the pulled revision. Preserve any unsaved edits first.")));
		}
	}
	liveOverleafSyncLock_.reset();
	if (Buffer * const synced = theBufferList().getBuffer(path))
		synced->reconcileManagedSyncFile();
	liveOverleafSyncs_[requestId].result = result;
	liveOverleafSyncId_.clear();
	updateView();
}

QString GuiPdfPreview::syncLanguageError()
{
	QByteArray source;
	QString root;
	if (!guiView_.managedPreviewSource(source, root) || source.isEmpty())
		return QStringLiteral("无法检查当前文档，已暂停同步。");
	return previewLanguage(source).hasChinese ? QStringLiteral("还剩中文字符") : QString();
}

bool GuiPdfPreview::saveBeforeOverleafSync(bool automatic)
{
	Buffer & buffer = guiView_.documentBufferView()->buffer();
	if (buffer.isReadonly()) {
		showOverleafSyncStatus(qt_("The main LyX document is read-only."), -1, true);
		return false;
	}
	GuiWorkArea * const area = guiView_.workArea(buffer);
	GuiInputMethod * const input = area ? area->inputMethod() : nullptr;
	if (buffer.undo().activeUndoGroup() || (input && !input->preeditString().empty())) {
		showOverleafSyncStatus(qt_("Finish the current edit before syncing with Overleaf."), -1);
		return false;
	}
	if (!buffer.isClean()) {
		if (!buffer.save(Buffer::SaveMode::ExistingDocument)) {
			showOverleafSyncStatus(qt_("LyX could not save the document. Overleaf sync stopped."), -1, true);
			return false;
		}
		saveBuildPending_ = saveBuildPending_ || mode_ == QStringLiteral("save");
		updateState();
	}
	QString const error = syncLanguageError();
	if (error.isEmpty())
		return true;
	showOverleafSyncStatus(error, -1, true);
	if (!automatic)
		QMessageBox::warning(&guiView_, qt_("Sync with Overleaf"), error);
	return false;
}

void GuiPdfPreview::checkAutomaticOverleafSync()
{
	if (overleafAutoSyncChecking_ || overleafAutoSyncDeferred_ || building_ || buildReply_
	    || !overleafSyncBlocker(true).isEmpty() || !saveBeforeOverleafSync(true))
		return;
	overleafAutoSyncChecking_ = true;
	QPointer<GuiPdfPreview> const preview(this);
	GuiProjectDashboard::checkNativeAutoSync(this, context_.baseUrl, context_.projectId, context_.launchId,
		context_.capability.toUtf8(), [preview](GuiProjectDashboard::AutoSyncState state, QString const & message) {
			if (!preview || !preview->overleafAutoSyncChecking_)
				return;
			preview->overleafAutoSyncChecking_ = false;
			if (preview->shutdownRequested_ || !preview->overleafAutoSyncTimer_->isActive()
			    || !preview->overleafSyncBlocker(false).isEmpty())
				return;
			if (state == GuiProjectDashboard::AutoSyncState::Changed)
				preview->startOverleafSync(true);
			else if (state == GuiProjectDashboard::AutoSyncState::ManualRequired || state == GuiProjectDashboard::AutoSyncState::Failed) {
				preview->overleafAutoSyncDeferred_ = state == GuiProjectDashboard::AutoSyncState::ManualRequired;
				preview->showOverleafSyncStatus(message, -1, state == GuiProjectDashboard::AutoSyncState::Failed);
			}
		});
}

void GuiPdfPreview::startOverleafSync(bool automatic) {
	QString const blocker = overleafSyncBlocker(true);
	if (!blocker.isEmpty()) {
		if (!automatic)
			guiView_.message(qstring_to_ucs4(blocker));
		updateControls();
		return;
	}
	if ((automatic && (building_ || buildReply_)) || !saveBeforeOverleafSync(automatic))
		return;
	Buffer & buffer = guiView_.documentBufferView()->buffer();
	support::FileName const path = buffer.fileName();
	QString const expectedDiskSha256 = fileSha256(toqstr(path.absFileName()));
	if (expectedDiskSha256.isEmpty() || !buffer.fileName().isReadableFile() || buffer.isChecksumModified())
		return;
	overleafSyncLock_ = buffer.lockForManagedSync();
	overleafAutoSyncChecking_ = false;
	overleafAutoSyncDeferred_ = false;
	guiView_.updateToolbars();
	updateControls();
	QPointer<GuiPdfPreview> const preview(this);
	auto const adopted = std::make_shared<bool>(false);
	GuiProjectDashboard::startNativeSync(&guiView_, context_.baseUrl, context_.projectId,
		context_.launchId, context_.capability.toUtf8(), expectedDiskSha256,
		[preview](QString const & message, int checkpoint) {
			if (preview)
				preview->showOverleafSyncStatus(message, checkpoint);
		},
		[preview, path, adopted](QString const & digest) {
			if (!preview || preview->shutdownRequested_ || *adopted)
				return;
			if (Buffer * const synced = theBufferList().getBuffer(path))
				*adopted = preview->guiView_.adoptManagedSyncDocument(*synced, digest);
		},
		[preview, path, adopted](GuiProjectDashboard::SyncResult const & sync) {
			if (!preview)
				return;
			preview->overleafSyncLock_.reset();
			QString result = sync.message;
			bool failed = sync.failed;
			if (Buffer * const synced = theBufferList().getBuffer(path)) {
				synced->reconcileManagedSyncFile();
				if (sync.localUpdated && !*adopted) {
					result += QLatin1Char('\n') + qt_(
						"Reload the project's main LyX document to view the pulled revision. Preserve any unsaved edits first.");
					failed = true;
				}
			}
			if (preview) {
				preview->overleafAutoSyncDeferred_ = sync.needsManual;
				preview->showOverleafSyncStatus(result, -1, failed);
				preview->guiView_.updateToolbars();
				preview->updateView();
			}
		}, automatic);
}

void GuiPdfPreview::showOverleafSyncStatus(QString const & message, int checkpoint, bool failed)
{
	statusLabel_->setSyncStatus(message.isEmpty() ? qt_("Syncing…") : message, checkpoint, failed);
}

void GuiPdfPreview::setOverleafAutoSyncInterval(int minutes)
{
	auto const choices = overleafAutoSyncChoices_->actions();
	QAction * selected = choices.constFirst();
	for (QAction * choice : choices) {
		if (choice->data().toInt() == minutes) {
			selected = choice;
			break;
		}
	}
	selected->setChecked(true);
	QString const label = selected->text();
	overleafAutoSyncButton_->setText(label);
	QString const name = qt_("Automatic Overleaf sync") + QStringLiteral(" (%1)").arg(label);
	overleafAutoSyncButton_->setAccessibleName(name);
	QString const description = qt_("Automatic sync saves the LyX document and downloads Overleaf changes. Use Sync with Overleaf to publish local changes.");
	overleafAutoSyncButton_->setAccessibleDescription(description);
	overleafAutoSyncButton_->setToolTip(name + QLatin1Char('\n') + description);
}

void GuiPdfPreview::setOverleafAutoSyncIntervalChangedHandler(std::function<void(int)> handler)
{
	overleafAutoSyncIntervalChanged_ = std::move(handler);
}

void GuiPdfPreview::updateControls() {
	buildButton_->setEnabled(canRequestBuild());
	saveButton_->setEnabled(context_.valid && activeBufferMatchesContext()
		&& canonicalBufferUnsaved() && !building_);
	QString const syncBlocker = overleafSyncBlocker(false);
	overleafSyncButton_->setVisible(context_.valid && !shutdownRequested_);
	overleafAutoSyncButton_->setVisible(context_.valid && !shutdownRequested_);
	overleafSyncButton_->setEnabled(syncBlocker.isEmpty());
	QString const syncLabel = overleafSyncButton_->text();
	overleafSyncButton_->setToolTip(syncBlocker.isEmpty() ? syncLabel
		: syncLabel + QLatin1Char('\n') + syncBlocker);
	if (edgeSyncButton_)
		edgeSyncButton_->setEnabled(canHandleForwardSearch());
	if (edgeInverseButton_) {
		bool const inverseReady = canHandleInverseSearch();
		edgeInverseButton_->setEnabled(inverseReady);
		edgeInverseButton_->setToolTip(inverseReady
			? qt_("Sync the start of the PDF selection or the clicked PDF location to LyX.")
			: qt_("Build the current LyX document to sync from PDF"));
	}
	modeCombo_->setEnabled(context_.valid && statusHydrated_ && !modeUpdatePending_);
	engineCombo_->setEnabled(context_.valid && statusHydrated_ && !building_
		&& !compilerUpdatePending_);
	zoomSpin_->setEnabled(canvas_ != nullptr && canvas_->pageCount() > 0);
	zoomOutButton_->setEnabled(zoomSpin_->isEnabled());
	zoomInButton_->setEnabled(zoomSpin_->isEnabled());
	openInReaderButton_->setEnabled(zoomSpin_->isEnabled() && !pdfPath_.isEmpty() && !shutdownRequested_);
	statusLabel_->setBuildDetail(status_ == QStringLiteral("failed") && !pdfPath_.isEmpty()
		? qt_("Build failed; showing the last successful PDF.\n%1").arg(generationError_)
		: generationError_);
}

bool GuiPdfPreview::canHandleForwardSearch() const {
	bool const live = status_ == QStringLiteral("current") || status_ == QStringLiteral("live");
	return live && !revisionId_.isEmpty() && activeBufferMatchesContext()
		&& (!canonicalBufferUnsaved() || sourceSnapshot_);
}

bool GuiPdfPreview::canHandleInverseSearch() const {
	return context_.valid && statusHydrated_ && !shutdownRequested_ && !building_
		&& canvas_->pageCount() > 0 && synctexAvailable_ && !revisionId_.isEmpty()
		&& !rootTexFile_.isEmpty() && activeBufferMatchesContext()
		&& !sourceDigest_.isEmpty() && sourceDigest_ == canonicalDigest_
		&& (sourceSnapshot_ ? !sourceSnapshotDigest_.isEmpty() : !canonicalBufferUnsaved());
}

void GuiPdfPreview::documentSaved() {
	if (context_.valid && activeBufferMatchesContext()) {
		performanceTrace(QStringLiteral("lyx.document_saved"), QJsonObject{
			{QStringLiteral("projectId"), context_.projectId},
			{QStringLiteral("state"), status_},
			{QStringLiteral("mode"), mode_},
			{QStringLiteral("statusHydrated"), statusHydrated_},
			{QStringLiteral("building"), building_},
			{QStringLiteral("canonicalDigest"), canonicalDigest_},
			{QStringLiteral("loadedDigest"), sourceDigest_}
		});
		saveBuildPending_ = true;
		if (canRequestBuild()) {
			saveBuildPending_ = false;
			performanceTrace(QStringLiteral("lyx.save_build_dispatched"), QJsonObject{
				{QStringLiteral("projectId"), context_.projectId},
				{QStringLiteral("deferred"), false}
			});
			requestBuild(QStringLiteral("save"));
		} else {
			requestStatus();
		}
	}
}

void GuiPdfPreview::forwardSearch(int line, int sourceBodyLine) {
	if (!canHandleForwardSearch())
		return;
	QString const generatedFile = rootTexFile_;
	if (generatedFile.isEmpty()) {
		showSyncTeXStatus(QStringLiteral("Forward SyncTeX: generated file unavailable"));
		return;
	}
	showSyncTeXStatus(QStringLiteral("Forward SyncTeX: %1:%2")
		.arg(generatedFile).arg(line));
	quint64 const sequence = ++commandSequence_;
	QString const revision = revisionId_;
	QUrl url(endpoint(QStringLiteral("/synctex/view")));
	QUrlQuery query;
	query.addQueryItem(QStringLiteral("revisionId"), revision);
	query.addQueryItem(QStringLiteral("generatedFile"), generatedFile);
	query.addQueryItem(QStringLiteral("line"), QString::number(line));
	query.addQueryItem(QStringLiteral("column"), QStringLiteral("0"));
	query.addQueryItem(QStringLiteral("sourceBodyLine"), QString::number(sourceBodyLine));
	if (!canonicalDigest_.isEmpty())
		query.addQueryItem(QStringLiteral("expectedDigest"), canonicalDigest_);
	url.setQuery(query);
	sendRequestUrl(QStringLiteral("GET"), url, QByteArray(),
		[this, sequence, revision, generatedFile, line](QByteArray const & bytes, int status) {
			if (sequence != commandSequence_ || revision != revisionId_ || !canHandleForwardSearch())
				return;
			if (status < 200 || status >= 300) {
				showSyncTeXStatus(QStringLiteral("Forward SyncTeX failed: HTTP %1")
					.arg(status));
				return;
			}
			QJsonParseError error;
			QJsonDocument json = QJsonDocument::fromJson(bytes, &error);
			if (error.error != QJsonParseError::NoError || !json.isObject()) {
				showSyncTeXStatus(QStringLiteral("Forward SyncTeX failed: invalid response"));
				return;
			}
			QJsonObject object = json.object();
			int page = object.value(QStringLiteral("page")).toInt(-1);
			if (page < 1 || page > canvas_->pageCount()
			    || !object.value(QStringLiteral("x")).isDouble()
			    || !object.value(QStringLiteral("y")).isDouble()) {
				showSyncTeXStatus(QStringLiteral("Forward SyncTeX failed: no PDF location"));
				return;
			}
			QPointF point(object.value(QStringLiteral("x")).toDouble(), object.value(QStringLiteral("y")).toDouble());
			QRectF box;
			if (object.value(QStringLiteral("boxX")).isDouble() && object.value(QStringLiteral("boxY")).isDouble()) {
				box = QRectF(object.value(QStringLiteral("boxX")).toDouble(),
					object.value(QStringLiteral("boxY")).toDouble(),
					object.value(QStringLiteral("width")).toDouble(), object.value(QStringLiteral("height")).toDouble());
			}
			int const generatedLine = object.value(QStringLiteral("generatedLine")).toInt(line);
			QString const result = QStringLiteral("Forward SyncTeX: %1:%2 -> page %3")
				.arg(generatedFile).arg(generatedLine).arg(page);
			showSyncTeXStatus(result);
			canvas_->showLocation(page - 1, point, box);
			updatePageLabel();
		});
}

void GuiPdfPreview::postEdit(int page, QPointF point) {
	if (!canHandleInverseSearch()) {
		showSyncTeXStatus(qt_("Build the current LyX document to sync from PDF"));
		return;
	}
	showSyncTeXStatus(qt_("PDF to LyX: page %1")
		.arg(page + 1));
	quint64 const sequence = ++commandSequence_;
	QString const revision = revisionId_;
	int const bufferId = guiView_.documentBufferView()->buffer().id();
	QJsonObject body;
	body.insert(QStringLiteral("revisionId"), revision);
	body.insert(QStringLiteral("page"), page + 1);
	body.insert(QStringLiteral("x"), point.x());
	body.insert(QStringLiteral("y"), point.y());
	body.insert(QStringLiteral("expectedDigest"), sourceDigest_);
	sendRequest(QStringLiteral("POST"), QStringLiteral("/synctex/edit"), QJsonDocument(body).toJson(QJsonDocument::Compact),
		[this, sequence, revision, bufferId](QByteArray const & bytes, int status) {
			if (sequence != commandSequence_)
				return;
			if (revisionId_ != revision || !canHandleInverseSearch()
			    || guiView_.documentBufferView()->buffer().id() != bufferId) {
				showSyncTeXStatus(qt_("PDF or LyX changed during sync. Try again."));
				return;
			}
			if (status < 200 || status >= 300) {
				if (status == 409) {
					showSyncTeXStatus(qt_("PDF or LyX changed during sync. Try again."));
					requestStatus();
				} else if (status == 422) {
					showSyncTeXStatus(qt_("No SyncTeX source near this PDF location"));
				} else {
					showSyncTeXStatus(qt_("PDF to LyX sync failed (HTTP %1)").arg(status));
				}
				return;
			}
			QJsonParseError error;
			QJsonDocument const document = QJsonDocument::fromJson(bytes, &error);
			if (error.error != QJsonParseError::NoError || !document.isObject()) {
				showSyncTeXStatus(qt_("Invalid PDF to LyX sync response"));
				return;
			}
			QJsonObject const parsed = document.object();
			QString const file = parsed.value(QStringLiteral("generatedFile")).toString();
			int const line = parsed.value(QStringLiteral("line")).toInt(-1);
			if (parsed.value(QStringLiteral("revisionId")).toString() != revision
			    || file.isEmpty() || line < 1) {
				showSyncTeXStatus(qt_("No SyncTeX source for the displayed PDF"));
				return;
			}
			QString const generated = QDir::cleanPath(QDir::fromNativeSeparators(file));
			if (QDir::isAbsolutePath(generated) || generated.contains(QChar(':'))
			    || pathEscapesRoot(generated)) {
				showSyncTeXStatus(qt_("Invalid SyncTeX source path"));
				return;
			}
			bool const isRoot = generated.compare(
				QDir::cleanPath(QDir::fromNativeSeparators(rootTexFile_)), Qt::CaseInsensitive) == 0;
			QString canonicalFile = context_.canonicalLyxPath;
			if (!isRoot) {
				if (!generated.endsWith(QStringLiteral(".tex"), Qt::CaseInsensitive)) {
					showSyncTeXStatus(qt_("No LyX document for this TeX source"));
					return;
				}
				QFileInfo const rootInfo(canonicalFile);
				QDir const root(QFileInfo(rootInfo.canonicalFilePath()).absolutePath());
				QString const child = generated.chopped(4) + QStringLiteral(".lyx");
				canonicalFile = QFileInfo(rootInfo.dir().filePath(child)).canonicalFilePath();
				QString const relative = root.relativeFilePath(canonicalFile);
				if (canonicalFile.isEmpty() || QDir::isAbsolutePath(relative)
				    || pathEscapesRoot(relative)) {
					showSyncTeXStatus(qt_("No LyX document for this TeX source"));
					return;
				}
			}
			QString const jumpError = guiView_.jumpToManagedPreviewRow(canonicalFile, line,
				parsed.value(QStringLiteral("generatedBodyLine")).toInt(0),
				isRoot && sourceSnapshot_ ? sourceSnapshotDigest_ : QString());
			if (!jumpError.isEmpty()) {
				showSyncTeXStatus(jumpError);
				return;
			}
			leavePdfFullScreen();
			if (GuiWorkArea * editor = guiView_.currentMainWorkArea()) {
				editor->bufferView().processUpdateFlags(Update::Force | Update::FitCursor);
				editor->setFocus(Qt::OtherFocusReason);
			}
			showSyncTeXStatus(qt_("PDF to LyX: %1:%2").arg(file).arg(line));
		});
}

void GuiPdfPreview::onBufferViewChanged() { updateState(); }

bool GuiPdfPreview::activeBufferMatchesContext() const {
	BufferView const * view = guiView_.documentBufferView();
	if (!view || context_.canonicalLyxPath.isEmpty())
		return false;
	return comparablePath(toqstr(from_utf8(view->buffer().absFileName()))) ==
		comparablePath(context_.canonicalLyxPath);
}

bool GuiPdfPreview::canonicalBufferUnsaved() const {
	BufferView const * view = guiView_.documentBufferView();
	return activeBufferMatchesContext() && view && !view->buffer().isClean();
}

} // namespace frontend
} // namespace lyx
#else

#include "GuiView.h"
#include <QLabel>

namespace lyx {
namespace frontend {

GuiPdfPreview::GuiPdfPreview(GuiView & parent)
	: DockView(parent, "pdf-preview", QStringLiteral("PDF Preview unavailable (Qt 6 QtPdf required)"),
		Qt::RightDockWidgetArea, Qt::WindowFlags()) {
	setWidget(new QLabel(QStringLiteral("PDF Preview requires a Qt 6 build with QtPdf."), this));
	setEnabled(false);
}

} // namespace frontend
} // namespace lyx
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

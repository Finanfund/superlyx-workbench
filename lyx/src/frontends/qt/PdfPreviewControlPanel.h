// -*- C++ -*-
#ifndef LYX_PDF_PREVIEW_CONTROL_PANEL_H
#define LYX_PDF_PREVIEW_CONTROL_PANEL_H

#include <QApplication>
#include <QComboBox>
#include <QCursor>
#include <QHBoxLayout>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QSettings>
#include <QTimer>
#include <QToolButton>
#include <QVBoxLayout>

#include <array>
#include <limits>

namespace lyx {
namespace frontend {

class PdfPreviewControlPanel final : public QWidget {
public:
	using ControlList = QList<QWidget *>;
	static constexpr int actionWidth = 24;

	explicit PdfPreviewControlPanel(QWidget * parent)
		: QWidget(parent), layout_(new QVBoxLayout(this))
	{
		setObjectName(QStringLiteral("pdfPreviewControlPanel"));
		setAttribute(Qt::WA_StyledBackground);
		setStyleSheet(QStringLiteral(
			"#pdfPreviewControlPanel { border-bottom: 1px solid palette(mid); }"
			"#pdfPreviewControlPanel QToolButton[pdfPreviewAction=true] { min-width: 22px; min-height: 22px; padding: 0; border-radius: 4px; }"
			"#pdfPreviewControlPanel QToolButton[pdfPreviewAction=true]:hover { background: palette(midlight); }"
			"#pdfPreviewControlPanel QToolButton#pdfBuildButton { background: #238636; }"
			"#pdfPreviewControlPanel QToolButton#pdfBuildButton:hover { background: #2ea043; }"
			"#pdfPreviewControlPanel QToolButton#pdfDarkButton:checked { background: palette(highlight); }"));
		layout_->setContentsMargins(6, 2, 4, 3);
		layout_->setSpacing(3);
		layout_->setSizeConstraint(QLayout::SetNoConstraint);
		sourceOutline_ = makeDragIndicator(QStringLiteral("border: 2px solid palette(highlight); border-radius: 4px;"));
		insertionBar_ = makeDragIndicator(QStringLiteral("background: palette(highlight); border-radius: 1px;"));
		holdTimer_.setSingleShot(true);
		holdTimer_.setTimerType(Qt::PreciseTimer);
		connect(&holdTimer_, &QTimer::timeout, this, [this] {
			if (!pressed_)
				return;
			if (auto * button = qobject_cast<QToolButton *>(pressed_))
				button->setDown(false);
			dragging_ = true;
			setCursor(Qt::ClosedHandCursor);
			sourceOutline_->setGeometry(pressed_->geometry().adjusted(-1, -1, 1, 1));
			sourceOutline_->show();
			sourceOutline_->raise();
			showDropSlot(mapFromGlobal(QCursor::pos()));
		});
	}

	void setGroups(ControlList const & actions, ControlList const & selectors)
	{
		groups_ = {actions, selectors};
		for (qsizetype i = 0; i < actions.size() + selectors.size(); ++i) {
			auto * row = new QHBoxLayout;
			row->setSpacing(spacing_);
			layout_->addLayout(row);
			rows_.append(row);
		}
		restoreOrder();
		arrange();
		// A disabled action can still be repositioned. Observe the press before
		// Qt skips disabled widgets or opens a combo/menu on mouse-down.
		qApp->installEventFilter(this);
	}

	QSize minimumSizeHint() const override
	{
		return QSize(0, QWidget::minimumSizeHint().height());
	}

protected:
	bool event(QEvent * event) override
	{
		if (event->type() == QEvent::LayoutRequest)
			arrange();
		return QWidget::event(event);
	}

	void resizeEvent(QResizeEvent * event) override
	{
		QWidget::resizeEvent(event);
		arrange();
	}

	bool eventFilter(QObject * watched, QEvent * event) override
	{
		switch (event->type()) {
		case QEvent::MouseButtonPress:
		case QEvent::MouseButtonDblClick: {
			auto * receiver = qobject_cast<QWidget *>(watched);
			auto * mouse = static_cast<QMouseEvent *>(event);
			if (pressed_ || mouse->button() != Qt::LeftButton || !receiver
			    || receiver->window() != window() || (receiver != this && !isAncestorOf(receiver)))
				break;
			QPoint const point = mapFromGlobal(mouse->globalPosition().toPoint());
			if (QWidget * control = controlAt(point)) {
				pressed_ = control;
				pressPosition_ = point;
				holdTimer_.start(420);
				if (auto * button = qobject_cast<QToolButton *>(control); button && button->isEnabled())
					button->setDown(true);
				grabMouse();
				return true;
			}
			break;
		}
		case QEvent::MouseMove:
			if (pressed_ && watched->isWidgetType()) {
				auto * mouse = static_cast<QMouseEvent *>(event);
				QPoint const point = mapFromGlobal(mouse->globalPosition().toPoint());
				if (dragging_)
					showDropSlot(point);
				else if ((point - pressPosition_).manhattanLength() >= QApplication::startDragDistance()) {
					holdTimer_.stop();
					if (auto * button = qobject_cast<QToolButton *>(pressed_))
						button->setDown(false);
				}
				return true;
			}
			break;
		case QEvent::MouseButtonRelease:
			if (pressed_ && watched->isWidgetType()) {
				auto * mouse = static_cast<QMouseEvent *>(event);
				if (mouse->button() != Qt::LeftButton)
					break;
				QWidget * control = pressed_;
				QPoint const point = mapFromGlobal(mouse->globalPosition().toPoint());
				bool const click = holdTimer_.isActive() && control->geometry().contains(point);
				DropSlot const slot = dragging_ && !control->geometry().contains(point)
					? dropSlot(point) : DropSlot{};
				endGesture();
				if (slot.target || slot.emptyGroup >= 0)
					moveControl(control, slot);
				else if (click && control->isEnabled())
					activateControl(control);
				return true;
			}
			break;
		case QEvent::ShortcutOverride:
			if (pressed_ && static_cast<QKeyEvent *>(event)->key() == Qt::Key_Escape) {
				event->accept();
				return true;
			}
			break;
		case QEvent::KeyPress:
			if (pressed_ && static_cast<QKeyEvent *>(event)->key() == Qt::Key_Escape) {
				endGesture();
				return true;
			}
			break;
		case QEvent::WindowDeactivate:
			if (pressed_ && watched == window())
				endGesture();
			break;
		case QEvent::UngrabMouse:
			if (pressed_ && watched == this)
				endGesture();
			break;
		case QEvent::Hide:
			if (pressed_ && (watched == this || watched == pressed_))
				endGesture();
			break;
		case QEvent::ShowToParent:
		case QEvent::HideToParent:
			if (auto * control = qobject_cast<QWidget *>(watched);
			    control && (groups_[0].contains(control) || groups_[1].contains(control)))
				QTimer::singleShot(0, this, [this] { arrange(); });
			break;
		default:
			break;
		}
		return QWidget::eventFilter(watched, event);
	}

private:
	using Groups = std::array<ControlList, 2>;

	struct DropSlot {
		QWidget * target = nullptr;
		bool before = false;
		int emptyGroup = -1;
	};

	static QString settingsKey() { return QStringLiteral("pdf-preview/control-layout"); }

	QWidget * makeDragIndicator(QString const & style)
	{
		auto * indicator = new QWidget(this);
		indicator->setAttribute(Qt::WA_TransparentForMouseEvents);
		indicator->setAttribute(Qt::WA_StyledBackground);
		indicator->setStyleSheet(QStringLiteral("QWidget { ") + style + QStringLiteral(" }"));
		indicator->hide();
		return indicator;
	}

	void restoreOrder()
	{
		QStringList const order = QSettings().value(settingsKey()).toStringList();
		Groups restored;
		size_t group = 0;
		for (QString const & id : order) {
			if (id == QStringLiteral("|")) {
				group = 1;
				continue;
			}
			for (auto const & controls : groups_)
				for (QWidget * control : controls)
					if (control->objectName() == id && !restored[0].contains(control)
					    && !restored[1].contains(control))
						restored[group].append(control);
		}
		for (size_t i = 0; i < groups_.size(); ++i)
			for (QWidget * control : groups_[i])
				if (!restored[0].contains(control) && !restored[1].contains(control))
					restored[i].append(control);
		groups_ = restored;
	}

	void moveControl(QWidget * control, DropSlot const & slot)
	{
		if (control == slot.target)
			return;
		Groups next = groups_;
		for (auto & controls : next)
			controls.removeOne(control);
		if (slot.emptyGroup >= 0)
			next[slot.emptyGroup].append(control);
		for (auto & controls : next) {
			qsizetype const index = controls.indexOf(slot.target);
			if (index >= 0) {
				controls.insert(index + (slot.before ? 0 : 1), control);
				break;
			}
		}
		if (next == groups_)
			return;
		groups_ = next;
		QStringList order;
		for (QWidget * item : groups_[0])
			order.append(item->objectName());
		order.append(QStringLiteral("|"));
		for (QWidget * item : groups_[1])
			order.append(item->objectName());
		QSettings().setValue(settingsKey(), order);
		arrange();
		layout_->activate();
	}

	QWidget * controlAt(QPoint const & point) const
	{
		for (auto const & controls : groups_)
			for (QWidget * control : controls)
				if (!control->isHidden() && control->geometry().contains(point))
					return control;
		return nullptr;
	}

	DropSlot dropSlot(QPoint const & point) const
	{
		if (!rect().contains(point))
			return {};
		if (groups_[0].isEmpty() && point.y() < 7)
			return {nullptr, false, 0};
		if (groups_[1].isEmpty() && point.y() >= height() - 7)
			return {nullptr, false, 1};
		ControlList const * nearest = nullptr;
		int distance = std::numeric_limits<int>::max();
		for (auto const & row : visibleRows_) {
			if (row.isEmpty())
				continue;
			int const rowDistance = qAbs(row.front()->geometry().center().y() - point.y());
			if (rowDistance < distance) {
				nearest = &row;
				distance = rowDistance;
			}
		}
		if (!nearest)
			return {};
		for (QWidget * control : *nearest)
			if (point.x() < control->geometry().center().x())
				return {control, true};
		return {nearest->back(), false};
	}

	void showDropSlot(QPoint const & point)
	{
		DropSlot const slot = dropSlot(point);
		if (pressed_->geometry().contains(point)) {
			insertionBar_->hide();
			return;
		}
		if (slot.emptyGroup >= 0) {
			insertionBar_->setGeometry(4, slot.emptyGroup ? height() - 4 : 1, width() - 8, 3);
			insertionBar_->show();
			insertionBar_->raise();
			return;
		}
		if (!slot.target || slot.target == pressed_) {
			insertionBar_->hide();
			return;
		}
		QRect const target = slot.target->geometry();
		int const x = slot.before ? target.left() - 2 : target.right() + 1;
		insertionBar_->setGeometry(x, target.top(), 3, target.height());
		insertionBar_->show();
		insertionBar_->raise();
	}

	void endGesture()
	{
		auto * button = qobject_cast<QToolButton *>(pressed_);
		pressed_ = nullptr;
		dragging_ = false;
		holdTimer_.stop();
		sourceOutline_->hide();
		insertionBar_->hide();
		unsetCursor();
		if (mouseGrabber() == this)
			releaseMouse();
		if (button)
			button->setDown(false);
	}

	static void activateControl(QWidget * control)
	{
		if (control->focusPolicy() & Qt::ClickFocus)
			control->setFocus(Qt::MouseFocusReason);
		if (auto * combo = qobject_cast<QComboBox *>(control))
			combo->showPopup();
		else if (auto * button = qobject_cast<QToolButton *>(control)) {
			if (button->menu() && button->popupMode() == QToolButton::InstantPopup)
				button->showMenu();
			else
				button->click();
		}
	}

	static int minimumWidthOf(QWidget const * control)
	{
		return control->minimumWidth() > 0 ? control->minimumWidth() : control->minimumSizeHint().width();
	}

	void arrange()
	{
		if (groups_[0].isEmpty() && groups_[1].isEmpty())
			return;
		QMargins const margins = layout_->contentsMargins();
		int const rowWidth = width() - margins.left() - margins.right();
		// Persist only the user's two groups. Extra rows are temporary wraps.
		VisualRows next(rows_.size());
		ControlList const & primary = groups_[0];
		// Keep the dock controls at the right edge while they end the first group.
		qsizetype anchored = 0;
		for (auto it = primary.crbegin(); it != primary.crend(); ++it) {
			QString const id = (*it)->objectName();
			if (id != QStringLiteral("pdfFullScreenButton") && id != QStringLiteral("pdfCloseButton"))
				break;
			++anchored;
		}
		int room = rowWidth + spacing_;
		for (qsizetype i = primary.size() - anchored; i < primary.size(); ++i)
			room -= minimumWidthOf(primary[i]) + spacing_;
		qsizetype row = 0;
		for (size_t group = 0; group < groups_.size(); ++group) {
			if (group > 0 && (!next[row].isEmpty() || anchored > 0)) {
				++row;
				room = rowWidth + spacing_;
			}
			ControlList const & controls = groups_[group];
			qsizetype const count = controls.size() - (group == 0 ? anchored : 0);
			for (qsizetype i = 0; i < count; ++i) {
				QWidget * control = controls[i];
				if (control->isHidden())
					continue;
				int const width = minimumWidthOf(control) + spacing_;
				if (room < width && (!next[row].isEmpty() || (row == 0 && anchored > 0))) {
					++row;
					room = rowWidth + spacing_;
				}
				next[row].append(control);
				room -= width;
			}
		}
		for (qsizetype i = primary.size() - anchored; i < primary.size(); ++i)
			next[0].append(primary[i]);
		if (next == visibleRows_ && anchored == anchored_)
			return;
		for (qsizetype i = 0; i < rows_.size(); ++i) {
			auto * target = rows_[i];
			while (target->count())
				delete target->takeAt(0);
			ControlList const & controls = next[i];
			qsizetype const stretchAt = controls.size() - (i == 0 ? anchored : 0);
			for (qsizetype j = 0; j < controls.size(); ++j) {
				if (j == stretchAt)
					target->addStretch();
				target->addWidget(controls[j], 0, Qt::AlignVCenter);
			}
			if (stretchAt == controls.size() && !controls.isEmpty())
				target->addStretch();
		}
		visibleRows_ = next;
		anchored_ = anchored;
		updateGeometry();
	}

	static constexpr int spacing_ = 3;
	using VisualRows = QList<ControlList>;
	QVBoxLayout * layout_;
	QList<QHBoxLayout *> rows_;
	VisualRows visibleRows_{};
	Groups groups_;
	qsizetype anchored_ = 0;
	QTimer holdTimer_;
	QWidget * sourceOutline_;
	QWidget * insertionBar_;
	QWidget * pressed_ = nullptr;
	QPoint pressPosition_;
	bool dragging_ = false;
};


} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

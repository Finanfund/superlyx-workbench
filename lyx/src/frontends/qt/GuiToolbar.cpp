/**
 * \file qt/GuiToolbar.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Lars Gullik Bjønnes
 * \author John Levon
 * \author Jean-Marc Lasgouttes
 * \author Angus Leeming
 * \author Stefan Schimanski
 * \author Abdelrazak Younes
 *
 * Full author contact details are available in file CREDITS.
 */

#include <config.h>

#include "GuiToolbar.h"

#include "Action.h"
#include "Buffer.h"
#include "BufferParams.h"
#include "BufferView.h"
#include "ColorCode.h"
#include "Cursor.h"
#include "CutAndPaste.h"
#include "FuncRequest.h"
#include "FuncStatus.h"
#include "GuiApplication.h"
#include "GuiCommandBuffer.h"
#include "GuiView.h"
#include "IconPalette.h"
#include "InsetIterator.h"
#include "InsertTableWidget.h"
#include "KeyMap.h"
#include "LayoutBox.h"
#include "LyX.h"
#include "Menus.h"
#include "PaintedIcon.h"
#include "qt_helpers.h"
#include "Session.h"
#include "Text.h"
#include "TextClass.h"
#include "Toolbars.h"

#include "insets/InsetFloat.h"
#include "insets/InsetNote.h"
#include "insets/InsetText.h"

#include "support/convert.h"
#include "support/debug.h"
#include "support/docstring_list.h"
#include "support/gettext.h"
#include "support/lstrings.h"

#include <QActionGroup>
#include <QColor>
#include <QMenu>
#include <QPainter>
#include <QPainterPath>
#include <QSettings>
#include <QShowEvent>
#include <QString>
#include <QToolBar>
#include <QToolButton>

#include "support/lassert.h"

using namespace std;
using namespace lyx::support;

namespace lyx {
namespace frontend {

QIcon DynamicMenuButton::icon_textstyle_apply_;
QIcon DynamicMenuButton::icon_undo_;
QIcon DynamicMenuButton::icon_paste_;


GuiToolbar::GuiToolbar(ToolbarInfo const & tbinfo, GuiView & owner)
	: QToolBar(toqstr(tbinfo.gui_name), &owner), visibility_(0),
	  owner_(owner), command_buffer_(nullptr), tbinfo_(tbinfo), filled_(false),
	  restored_(false)
{
	setIconSize(owner.iconSize());
	connect(&owner, SIGNAL(iconSizeChanged(QSize)), this,
		SLOT(setIconSize(QSize)));
	setContextMenuPolicy(Qt::CustomContextMenu);
	connect(this, SIGNAL(customContextMenuRequested(QPoint)),
		SLOT(showContextMenu(QPoint)));

	// This is used by QMainWindow::restoreState for proper main window state
	// restoration.
	setObjectName(toqstr(tbinfo.name));
	restoreSession();
}


void GuiToolbar::setVisible(bool visible)
{
	// This is a hack to find out which toolbars have been restored by
	// MainWindow::restoreState and which toolbars should be initialized
	// by us (i.e., new toolbars)
	restored_ = true;
	// Record the actual visibility in toolbar state visibility_.
	// This is useful to restore the visibility of toolbars when
	// returning from full-screen. Therefore the recording is disabled
	// while LyX is in full-screen state.
	if (!owner_.isFullScreen()) {
		if (visible)
			visibility_ |= Toolbars::ON;
		else
			visibility_ &= ~Toolbars::ON;
	}
	QToolBar::setVisible(visible);
}


bool GuiToolbar::isRestored() const
{
	return restored_;
}


namespace {

enum class FoldGroup { Comments, Figures };

void foldAll(BufferView & bv, FoldGroup group, bool expand)
{
	Buffer & buffer = bv.buffer();
	if (bv.busy() || bv.replacingDocument() || buffer.managedSyncInProgress())
		return;

	// Walk the document tree, including the contents of closed insets.
	// Unlike inset-forall, do not move the cursor through every match.
	Cursor & cur = bv.cursor();
	auto const target = expand ? InsetCollapsible::Open : InsetCollapsible::Collapsed;
	bool changed = false;
	for (InsetIterator it = lyx::begin(buffer.inset()); it; ++it) {
		InsetCollapsible * inset;
		if (group == FoldGroup::Comments) {
			auto * note = dynamic_cast<InsetNote *>(it.nextInset());
			if (!note || note->params().type != InsetNoteParams::Comment)
				continue;
			inset = note;
		} else {
			auto * figure = dynamic_cast<InsetFloat *>(it.nextInset());
			if (!figure || figure->params().type != "figure")
				continue;
			inset = figure;
		}
		// An inset containing the caret may be temporarily auto-open.
		bool const inside = cur.isInside(inset);
		if (!inside && inset->status(bv) == target)
			continue;
		inset->setStatus(cur, target);
		if (inside && !expand)
			cur.clearSelection(); // setStatus moved the caret outside.
		changed = true;
	}
	if (changed)
		bv.processUpdateFlags(Update::Force);
}


QIcon foldIcon(FoldGroup group, bool expand)
{
	return paintedIcon(QSize(22, 22), [=](QPainter & p, QSize const & size) {
		p.scale(size.width() / 22.0, size.height() / 22.0);
		p.setRenderHint(QPainter::Antialiasing);
		QPalette const palette = QApplication::palette();
		p.setPen(QPen(palette.color(QPalette::ButtonText), 1.5,
		              Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
		if (group == FoldGroup::Comments) {
			QPainterPath bubble;
			bubble.moveTo(10, 15);
			bubble.lineTo(9, 15);
			bubble.lineTo(5, 18);
			bubble.lineTo(5, 15);
			bubble.quadTo(2, 15, 2, 12);
			bubble.lineTo(2, 6);
			bubble.quadTo(2, 3, 5, 3);
			bubble.lineTo(15, 3);
			bubble.quadTo(18, 3, 18, 6);
			bubble.lineTo(18, 9);
			p.drawPath(bubble);
			p.drawLine(6, 8, 14, 8);
		} else {
			p.drawRoundedRect(QRectF(2, 3, 16, 13), 2, 2);
			p.drawEllipse(QPointF(6, 7), 1, 1);
			p.drawPolyline(QPolygonF{{3, 14}, {8, 10}, {10, 12}, {14, 8}, {17, 11}});
		}
		bool const dark = palette.color(QPalette::Window).lightness() < 128;
		p.setPen(Qt::NoPen);
		p.setBrush(dark ? QColor(124, 202, 248) : QColor(30, 112, 181));
		p.drawEllipse(QPointF(16, 16), 5, 5);
		p.setPen(QPen(dark ? QColor(20, 44, 60) : QColor(Qt::white), 1.5,
		              Qt::SolidLine, Qt::RoundCap));
		p.drawLine(13, 16, 19, 16);
		if (expand)
			p.drawLine(16, 13, 16, 19);
	});
}

} // namespace


void GuiToolbar::fill()
{
	if (filled_)
		return;
	ToolbarInfo::item_iterator it = tbinfo_.items.begin();
	ToolbarInfo::item_iterator end = tbinfo_.items.end();
	for (; it != end; ++it)
		add(*it);
	// The Extra toolbar ends the top row, immediately after the thesaurus.
	if (tbinfo_.name == "extra") {
		addSeparator();
		auto addFold = [this](FoldGroup group, bool expand, QString const & name,
		                      QString const & label) {
			// Reuse the actions on refill, but resolve the active tab on each click.
			auto * action = findChild<QAction *>(name, Qt::FindDirectChildrenOnly);
			if (!action) {
				action = new QAction(foldIcon(group, expand), label, this);
				action->setObjectName(name);
				connect(action, &QAction::triggered, this, [this, group, expand] {
					BufferView * bv = owner_.documentBufferView();
					if (bv && !owner_.busy() && !bv->buffer().isReviewSnapshot())
						foldAll(*bv, group, expand);
				});
				auto updateEnabled = [this, action] {
					BufferView const * bv = owner_.documentBufferView();
					action->setEnabled(bv && !bv->buffer().isReviewSnapshot());
				};
				connect(this, &GuiToolbar::updated, action, updateEnabled);
				updateEnabled();
			}
			addAction(action);
			if (QWidget * button = widgetForAction(action)) {
				button->setObjectName(name);
				button->setAccessibleName(label);
			}
		};
		addFold(FoldGroup::Comments, true, "expandAllComments", QStringLiteral("展开所有注释"));
		addFold(FoldGroup::Comments, false, "collapseAllComments", QStringLiteral("折叠所有注释"));
		addFold(FoldGroup::Figures, true, "expandAllFigures", QStringLiteral("展开所有图片浮动体"));
		addFold(FoldGroup::Figures, false, "collapseAllFigures", QStringLiteral("折叠所有图片浮动体"));
	}
	filled_ = true;
}


void GuiToolbar::refill()
{
	filled_ = false;
	clear();
	fill();
}


void GuiToolbar::showEvent(QShowEvent * ev)
{
	fill();
	ev->accept();
}


void GuiToolbar::setVisibility(int visibility)
{
	visibility_ = visibility;
}


void GuiToolbar::showContextMenu(QPoint pos)
{
	QMenu * menu = guiApp->menus().menu(toqstr("context-toolbars"), owner_);
	menu->exec(mapToGlobal(pos));
}


Action * GuiToolbar::addItem(ToolbarItem const & item, bool menu)
{
	QString text = toqstr(item.label);
	QString tooltip = text;
	// Get the keys bound to this action, but keep only the
	// first one later
	KeyMap::Bindings bindings = theTopLevelKeymap().findBindings(*item.func);
	if (!bindings.empty()) {
		QString binding = toqstr(bindings.begin()->print(KeySequence::ForGui));
		if (menu)
			text += '\t' + binding;
		else
			tooltip += " [" + binding + "]";
	}

	Action * act = new Action(item.func, getIcon(*item.func, false), text,
	                          tooltip, this);
	if (item.type == ToolbarItem::BIDICOMMAND)
		act->setRtlIcon(getIcon(*item.func, false, true));

	actions_.append(act);
	return act;
}

namespace {

struct TextColorChoice {
	ColorCode code;
	char const * label;
	char const * value;
};


TextColorChoice const text_color_choices[] = {
	{ Color_black,     "Black",      "#000000" },
	{ Color_blue,      "Blue",       "#0000ff" },
	{ Color_brown,     "Brown",      "#a52a2a" },
	{ Color_cyan,      "Cyan",       "#00b7c7" },
	{ Color_darkgray,  "Dark gray",  "#555555" },
	{ Color_gray,      "Gray",       "#808080" },
	{ Color_green,     "Green",      "#008000" },
	{ Color_lightgray, "Light gray", "#d3d3d3" },
	{ Color_lime,      "Lime",       "#00d000" },
	{ Color_magenta,   "Magenta",    "#ff00ff" },
	{ Color_olive,     "Olive",      "#808000" },
	{ Color_orange,    "Orange",     "#ff8c00" },
	{ Color_pink,      "Pink",       "#ff69b4" },
	{ Color_purple,    "Purple",     "#800080" },
	{ Color_red,       "Red",        "#ff0000" },
	{ Color_teal,      "Teal",       "#008080" },
	{ Color_violet,    "Violet",     "#8a2be2" },
	{ Color_white,     "White",      "#ffffff" },
	{ Color_yellow,    "Yellow",     "#e6c700" }
};


QIcon colorSwatchIcon(QColor const & color)
{
	return paintedIcon(QSize(16, 16), [color](QPainter & painter, QSize const & size) {
		painter.scale(size.width() / 16.0, size.height() / 16.0);
		painter.setRenderHint(QPainter::Antialiasing, true);
		painter.setPen(QPen(QColor(96, 96, 96), 0.8));
		painter.setBrush(color);
		painter.drawRoundedRect(QRectF(2.0, 2.0, 12.0, 12.0), 2.0, 2.0);
	});
}


class TextColorButton : public QToolButton
{
public:
	explicit TextColorButton(GuiToolbar * bar)
		: QToolButton(bar), color_(Color_red), color_value_(QStringLiteral("#ff0000")),
		  color_label_(qt_("Red"))
	{
		setFocusPolicy(Qt::NoFocus);
		setPopupMode(QToolButton::MenuButtonPopup);
		setIconSize(bar->iconSize());

		QMenu * color_menu = new QMenu(this);
		QActionGroup * group = new QActionGroup(color_menu);
		group->setExclusive(true);
		for (TextColorChoice const & choice : text_color_choices) {
			QColor const color(QString::fromLatin1(choice.value));
			QAction * action = color_menu->addAction(colorSwatchIcon(color),
				qt_(choice.label));
			action->setCheckable(true);
			action->setData(static_cast<int>(choice.code));
			group->addAction(action);
			if (choice.code == Color_red)
				action->setChecked(true);
			connect(action, &QAction::triggered, this,
				[this, choice]() {
					color_ = choice.code;
					color_value_ = QString::fromLatin1(choice.value);
					color_label_ = qt_(choice.label);
					refreshIcon();
					applyColor();
				});
		}
		setMenu(color_menu);
		connect(this, &QToolButton::clicked, this,
			[this]() { applyColor(); });
		connect(bar, &QToolBar::iconSizeChanged, this,
			[this](QSize const & size) {
				setIconSize(size);
				refreshIcon();
			});
		connect(bar, &GuiToolbar::updated, this,
			[this]() { updateEnabled(); });
		refreshIcon();
		updateEnabled();
	}

private:
	FuncRequest colorRequest() const
	{
		return FuncRequest(LFUN_TEXTSTYLE_UPDATE,
			"color " + convert<string>(static_cast<int>(color_)),
			FuncRequest::TOOLBAR);
	}

	void applyColor()
	{
		dispatch(colorRequest());
	}

	void updateEnabled()
	{
		FuncStatus const status = getStatus(colorRequest());
		setEnabled(!status.unknown() && status.enabled());
	}

	void refreshIcon()
	{
		QSize logical_size = iconSize();
		if (!logical_size.isValid() || logical_size.isEmpty())
			logical_size = QSize(24, 24);
		QFont const text_font = font();
		QColor const ink = palette().color(QPalette::ButtonText);
		QColor const swatch(color_value_);
		setIcon(paintedIcon(logical_size, [text_font, ink, swatch](QPainter & painter, QSize const & size) {
			painter.setRenderHint(QPainter::Antialiasing, true);
			QFont icon_font = text_font;
			icon_font.setBold(true);
			icon_font.setPixelSize(qMax(10, size.height() - 7));
			painter.setFont(icon_font);
			painter.setPen(ink);
			painter.drawText(QRectF(0.0, -1.0, size.width(), size.height() - 3.0),
			                 Qt::AlignCenter, QStringLiteral("A"));
			painter.fillRect(QRectF(2.0, size.height() - 4.0, size.width() - 4.0, 3.0), swatch);
		}));
		setToolTip(qt_("Text color") + QStringLiteral(": ") + color_label_);
		setStatusTip(toolTip());
	}

	ColorCode color_;
	QString color_value_;
	QString color_label_;
};

class PaletteButton : public QToolButton
{
private:
	GuiToolbar * bar_;
	ToolbarItem const & tbitem_;
	bool initialized_;
public:
	PaletteButton(GuiToolbar * bar, ToolbarItem const & item)
		: QToolButton(bar), bar_(bar), tbitem_(item), initialized_(false)
	{
		QString const label = qt_(to_ascii(tbitem_.label));
		setToolTip(label);
		setStatusTip(label);
		setText(label);
		connect(bar_, SIGNAL(iconSizeChanged(QSize)),
			this, SLOT(setIconSize(QSize)));
		setCheckable(true);
		ToolbarInfo const * tbinfo = guiApp->toolbars().info(tbitem_.name);
		if (tbinfo)
			// use the icon of first action for the toolbar button
			setIcon(getIcon(*tbinfo->items.begin()->func, true));
	}

	void mousePressEvent(QMouseEvent * e) override
	{
		if (initialized_) {
			QToolButton::mousePressEvent(e);
			return;
		}

		initialized_ = true;

		ToolbarInfo const * tbinfo = guiApp->toolbars().info(tbitem_.name);
		if (!tbinfo) {
			LYXERR0("Unknown toolbar " << tbitem_.name);
			return;
		}
		IconPalette * panel = new IconPalette(this);
		QString const label = qt_(to_ascii(tbitem_.label));
		panel->setWindowTitle(label);
		connect(this, SIGNAL(clicked(bool)), panel, SLOT(setVisible(bool)));
		connect(panel, SIGNAL(visible(bool)), this, SLOT(setChecked(bool)));
		ToolbarInfo::item_iterator it = tbinfo->items.begin();
		ToolbarInfo::item_iterator const end = tbinfo->items.end();
		for (; it != end; ++it)
			if (!getStatus(*it->func).unknown())
				panel->addButton(bar_->addItem(*it));

		QToolButton::mousePressEvent(e);
	}
};

} // namespace


MenuButtonBase::MenuButtonBase(GuiToolbar * bar, ToolbarItem const & item)
	: QToolButton(bar), bar_(bar), tbitem_(item)
{
	setPopupMode(QToolButton::InstantPopup);
	QString const label = qt_(to_ascii(tbitem_.label));
	setToolTip(label);
	setStatusTip(label);
	setText(label);
	QString const name = toqstr(tbitem_.name);
	QStringList imagedirs;
	imagedirs << "images/math/" << "images/";
	for (int i = 0; i < imagedirs.size(); ++i) {
		QIcon const icon = getIcon(imagedirs.at(i), name, "svgz,png");
		if (!icon.isNull()) {
			setIcon(icon);
			break;
		}
	}
}


void MenuButtonBase::actionTriggered(QAction * action)
{
	QToolButton::setDefaultAction(action);
	setPopupMode(QToolButton::DelayedPopup);
}


StaticMenuButton::StaticMenuButton(
    GuiToolbar * bar, ToolbarItem const & item, bool const sticky)
	: MenuButtonBase(bar, item)
{
	if (sticky)
		connect(this, SIGNAL(triggered(QAction *)),
			this, SLOT(actionTriggered(QAction *)));
	connect(bar, SIGNAL(iconSizeChanged(QSize)),
		this, SLOT(setIconSize(QSize)));
	initialize();
}


void StaticMenuButton::initialize()
{
	QString const label = qt_(to_ascii(tbitem_.label));
	ButtonMenu * m = new ButtonMenu(label, this);
	m->setWindowTitle(label);
	m->setTearOffEnabled(true);
	connect(bar_, SIGNAL(updated()), m, SLOT(updateParent()));
	connect(bar_, SIGNAL(updated()), this, SLOT(updateTriggered()));
	ToolbarInfo const * tbinfo = guiApp->toolbars().info(tbitem_.name);
	if (!tbinfo) {
		LYXERR0("Unknown toolbar " << tbitem_.name);
		return;
	}
	ToolbarInfo::item_iterator it = tbinfo->items.begin();
	ToolbarInfo::item_iterator const end = tbinfo->items.end();
	for (; it != end; ++it)
		if (!getStatus(*it->func).unknown())
			m->add(bar_->addItem(*it, true));
	setMenu(m);
}


void StaticMenuButton::updateTriggered()
{
	if (!menu())
		return;

	bool enabled = false;
	QList<QAction *> acts = menu()->actions();
	for (auto const & act : acts)
		if (act->isEnabled()) {
			enabled = true;
			break;
		}
	// Enable the MenuButton if at least one menu item is enabled
	setEnabled(enabled);
	// If a disabled item is default, switch to InstantPopup
	// (this can happen if a user selects e.g. DVI and then
	// turns non-TeX fonts on)
	if (defaultAction() && !defaultAction()->isEnabled())
		setPopupMode(QToolButton::InstantPopup);
}


class DynamicMenuButton::Private
{
	/// noncopyable
	Private(Private const &);
	void operator=(Private const &);
public:
	Private() : inset_(nullptr) {}
	///
	DocumentClassConstPtr text_class_;
	///
	InsetText const * inset_;
};


DynamicMenuButton::DynamicMenuButton(GuiToolbar * bar, ToolbarItem const & item)
	: MenuButtonBase(bar, item), d(new Private())
{
	initialize();
}


DynamicMenuButton::~DynamicMenuButton() 
{ 
	delete d;
}


void DynamicMenuButton::initialize()
{
	QString const label = qt_(to_ascii(tbitem_.label));
	ButtonMenu * m = new ButtonMenu(label, this);
	m->setWindowTitle(label);
	m->setTearOffEnabled(true);
	connect(bar_, SIGNAL(updated()), m, SLOT(updateParent()));
	connect(bar_, SIGNAL(updated()), this, SLOT(updateTriggered()));
	connect(bar_, SIGNAL(iconSizeChanged(QSize)),
		this, SLOT(setIconSize(QSize)));
	setMenu(m);
}


bool DynamicMenuButton::isMenuType(string const & s)
{
	return s == "dynamic-custom-insets"
		|| s == "dynamic-char-styles"
		|| s == "textstyle-apply"
		|| s == "paste";
}


void DynamicMenuButton::resetIconCache()
{
	icon_textstyle_apply_ = getIcon(FuncRequest(LFUN_TEXTSTYLE_APPLY), false);
	icon_undo_ =  getIcon(FuncRequest(LFUN_UNDO), false);
	icon_paste_ = getIcon(FuncRequest(LFUN_PASTE), false);
}


void DynamicMenuButton::updateTriggered()
{
	QMenu * m = menu();
	// the menu should exist by this point
	// if not, we can at least avoid crashing in release mode
	LASSERT(m, return);
	GuiView const & owner = bar_->owner();
	BufferView const * bv = owner.currentBufferView();

	string const & menutype = tbitem_.name;
	if (menutype == "dynamic-custom-insets" || menutype == "dynamic-char-styles") {
		if (!bv) {
			m->clear();
			setEnabled(false);
			setMinimumWidth(sizeHint().width());
			d->text_class_.reset();
			d->inset_ = nullptr;
			return;
		}
		DocumentClassConstPtr text_class =
				bv->buffer().params().documentClassPtr();
		InsetText const * inset = &(bv->cursor().innerText()->inset());
		// if the text class has changed, then we need to reload the menu
		if (d->text_class_ != text_class) {
			d->text_class_ = text_class;
			// at the moment, we can just call loadFlexInsets, and it will
			// handle both types. if there were more types of menus, then we
			// might need to have other options.
			loadFlexInsets();
		}
		// remember where we are
		d->inset_ = inset;
		// note that enabling here might need to be more subtle if there
		// were other kinds of menus.
		setEnabled(!bv->buffer().isReadonly()
			   && !m->isEmpty()
			   && inset->insetAllowed(FLEX_CODE));
	} else if (menutype == "textstyle-apply") {
		m->clear();
		setPopupMode(QToolButton::MenuButtonPopup);
		if (!bv) {
			QToolButton::setIcon(icon_textstyle_apply_);
			setEnabled(false);
			return;
		}
		vector<docstring> ffList = bv->cursor().innerText()->getFreeFonts();
		unsigned int i = 0;
		Action * default_act = nullptr;
		for (auto const & f : ffList) {
			FuncRequest func(LFUN_TEXTSTYLE_APPLY, convert<docstring>(i),
					 FuncRequest::TOOLBAR);
			docstring const lb = char_type('&') + convert<docstring>(i)
				+ from_ascii(". ") + f ;
			Action * act = new Action(func, QIcon(), toqstr(lb), toqstr(f), this);
			m->addAction(act);
			// The most recent one is the default
			if (i == 0)
				default_act = act;
			++i;
		}
		// Add items to reset to defaults
		Action * reset_act = new Action(FuncRequest(LFUN_FONT_DEFAULT, FuncRequest::TOOLBAR),
						icon_undo_,
						qt_("&Reset to default (keep language)"),
						qt_("Reset all font settings to their defaults but keep language settings"), this);
		m->addAction(reset_act);
		Action * reset_act_lang = new Action(FuncRequest(LFUN_COMMAND_SEQUENCE, "font-default ; language reset",
								 FuncRequest::TOOLBAR),
						icon_undo_,
						qt_("Reset to default (including &language)"),
						qt_("Reset all font settings and the language to their defaults"), this);
		m->addAction(reset_act_lang);
		if (default_act)
			QToolButton::setDefaultAction(default_act);
		QToolButton::setIcon(icon_textstyle_apply_);
		setEnabled(lyx::getStatus(FuncRequest(LFUN_TEXTSTYLE_APPLY)).enabled()
			   || lyx::getStatus(FuncRequest(LFUN_FONT_DEFAULT)).enabled());
	} else if (menutype == "paste") {
		m->clear();
		setPopupMode(QToolButton::MenuButtonPopup);
		Action * default_action = new Action(FuncRequest(LFUN_PASTE),
						     icon_paste_,
						     qt_("Paste"), qt_("Paste"), this);
		if (!bv) {
			setEnabled(false);
			QToolButton::setDefaultAction(default_action);
			return;
		}
		docstring_list const sel = cap::availableSelections(&bv->buffer());

		docstring_list::const_iterator cit = sel.begin();
		docstring_list::const_iterator end = sel.end();

		for (unsigned int index = 0; cit != end; ++cit, ++index) {
			docstring const s = *cit;
			FuncRequest func(LFUN_PASTE, convert<docstring>(index),
					 FuncRequest::TOOLBAR);
			docstring const lb = char_type('&') + convert<docstring>(index)
				+ from_ascii(". ") + s ;
			Action * act = new Action(func, QIcon(), toqstr(lb), toqstr(s), this);
			m->addAction(act);
		}
		QToolButton::setDefaultAction(default_action);
		setEnabled(lyx::getStatus(FuncRequest(LFUN_PASTE)).enabled());
	}
}


void DynamicMenuButton::loadFlexInsets()
{
	QMenu * m = menu();
	m->clear();
	string const & menutype = tbitem_.name;
	InsetLyXType ftype;
	if (menutype == "dynamic-custom-insets")
		ftype = InsetLyXType::CUSTOM;
	else if (menutype == "dynamic-char-styles")
		ftype = InsetLyXType::CHARSTYLE;
	else {
		// this should have been taken care of earlier
		LASSERT(false, return);
	}

	TextClass::InsetLayouts const & inset_layouts = 
			d->text_class_->insetLayouts();
	for (auto const & iit : inset_layouts) {
		InsetLayout const & il = iit.second;
		if (il.lyxtype() != ftype)
			continue;
		docstring const name = iit.first;
		QString const loc_item = toqstr(translateIfPossible(
				prefixIs(name, from_ascii("Flex:")) ? 
				name.substr(5) : name));
		FuncRequest func(LFUN_FLEX_INSERT, 
				from_ascii("\"") + name + from_ascii("\""), FuncRequest::TOOLBAR);
		Action * act = 
				new Action(func, getIcon(func, false), loc_item, loc_item, this);
		m->addAction(act);
	}
}


void GuiToolbar::add(ToolbarItem const & item)
{
	switch (item.type) {
	case ToolbarItem::SEPARATOR:
		addSeparator();
		break;
	case ToolbarItem::LAYOUTS: {
		LayoutBox * layout = owner_.getLayoutDialog();
		QObject::connect(this, SIGNAL(iconSizeChanged(QSize)),
			layout, SLOT(setIconSize(QSize)));
		QAction * action = addWidget(layout);
		action->setVisible(true);
		break;
	}
	case ToolbarItem::TEXTCOLOR:
		addWidget(new TextColorButton(this));
		break;
	case ToolbarItem::MINIBUFFER:
		command_buffer_ = new GuiCommandBuffer(&owner_);
		addWidget(command_buffer_);
		/// \todo find a Qt5 equivalent to setHorizontalStretchable(true);
		//setHorizontalStretchable(true);
		break;
	case ToolbarItem::TABLEINSERT: {
		QToolButton * tb = new QToolButton;
		tb->setCheckable(true);
		tb->setIcon(getIcon(FuncRequest(LFUN_TABULAR_INSERT), true));
		QString const label = qt_(to_ascii(item.label));
		tb->setToolTip(label);
		tb->setStatusTip(label);
		tb->setText(label);
		InsertTableWidget * iv = new InsertTableWidget(tb);
		connect(tb, SIGNAL(clicked(bool)), iv, SLOT(show(bool)));
		connect(iv, SIGNAL(visible(bool)), tb, SLOT(setChecked(bool)));
		connect(this, SIGNAL(updated()), iv, SLOT(updateParent()));
		addWidget(tb);
		break;
		}
	case ToolbarItem::ICONPALETTE:
		addWidget(new PaletteButton(this, item));
		break;
	case ToolbarItem::POPUPMENU: {
		addWidget(new StaticMenuButton(this, item, false));
		break;
		}
	case ToolbarItem::STICKYPOPUPMENU: {
		addWidget(new StaticMenuButton(this, item, true));
		break;
		}
	case ToolbarItem::DYNAMICMENU: {
		// we only handle certain things
		if (DynamicMenuButton::isMenuType(item.name))
			addWidget(new DynamicMenuButton(this, item));
		else
			LYXERR0("Unknown dynamic menu type: " << item.name);
		break;
	}
	case ToolbarItem::BIDICOMMAND: {
		if (!getStatus(*item.func).unknown())
			addAction(addItem(item));
		break;
		}
	case ToolbarItem::COMMAND: {
		if (!getStatus(*item.func).unknown())
			addAction(addItem(item));
		break;
		}
	default:
		break;
	}
}


void GuiToolbar::update(int context)
{
	if (visibility_ & Toolbars::AUTO) {
		setVisible(visibility_ & context & Toolbars::ALLOWAUTO);
		if (isVisible() && commandBuffer() && (context & Toolbars::MINIBUFFER_FOCUS))
			commandBuffer()->setFocus();
	}

	// update visible toolbars only
	if (!isVisible())
		return;

	// This is a speed bottleneck because this is called on every keypress
	// and update calls getStatus, which copies the cursor at least two times
	for (auto const & action : actions_)
		action->update();

	LayoutBox * layout = owner_.getLayoutDialog();
	if (layout)
		layout->setEnabled(lyx::getStatus(FuncRequest(LFUN_LAYOUT)).enabled());

	// emit signal
	updated();
}


QString GuiToolbar::sessionKey() const
{
	return "views/" + QString::number(owner_.id()) + "/" + objectName();
}


void GuiToolbar::saveSession(QSettings & settings) const
{
	settings.setValue(sessionKey() + "/visibility", visibility_);
	settings.setValue(sessionKey() + "/movability", isMovable());
}


void GuiToolbar::restoreSession()
{
	QSettings settings;
	int const error_val = -1;
	int visibility =
		settings.value(sessionKey() + "/visibility", error_val).toInt();
	if (visibility == error_val || visibility == 0) {
		// This should not happen, but in case we use the defaults
		LYXERR(Debug::GUI, "Session settings could not be found! Defaults are used instead.");
		visibility =
			guiApp->toolbars().defaultVisibility(fromqstr(objectName()));
	}
	setVisibility(visibility);

	int movability = settings.value(sessionKey() + "/movability", true).toBool();
	setMovable(movability);
}


bool GuiToolbar::isVisibilityOn() const
{
	return visibility_ & Toolbars::ON;
}


void GuiToolbar::setState(string const & state)
{
	docstring newstate;
	if (state == "auto") {
		if (visibility_ & Toolbars::ALLOWAUTO) {
			visibility_ |= Toolbars::AUTO;
			hide();
			newstate = _("auto");
		} else
			owner_.message(bformat(_("Toolbar \"%1$s\" does not support state \"auto\""),
				qstring_to_ucs4(windowTitle())));
	} else {
		if (visibility_ & Toolbars::AUTO)
			visibility_ &= ~Toolbars::AUTO;
		if (state == "off") {
			hide();
			newstate = _("off");
		} else if (state == "on") {
			show();
			newstate = _("on");
		}
	}

	owner_.message(bformat(_("Toolbar \"%1$s\" state set to %2$s"),
		qstring_to_ucs4(windowTitle()), newstate));
}


void GuiToolbar::toggle()
{
	if (visibility_ & Toolbars::ALLOWAUTO) {
		if (!(visibility_ & Toolbars::AUTO) && !isVisibilityOn()) {
			setState("auto");
		} else {
			if (isVisibilityOn())
				setState("off");
			else
				setState("on");
		}
	} else {
		if (isVisible())
			setState("off");
		else
			setState("on");
	}
}

void GuiToolbar::movable(bool silent)
{
	// toggle movability
	setMovable(!isMovable());

	// manual update avoids bug in qt that the drag handle is not removed
	// properly, e.g. in Windows
	Q_EMIT update();

	// silence for toggling of many toolbars for performance
	if (!silent) {
		docstring state;
		if (isMovable())
			state = _("movable");
		else
			state = _("immovable");
		owner_.message(bformat(_("Toolbar \"%1$s\" state set to %2$s"),
			qstring_to_ucs4(windowTitle()), state));
	}
}

} // namespace frontend
} // namespace lyx

#include "moc_GuiToolbar.cpp"

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

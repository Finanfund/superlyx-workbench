// -*- C++ -*-
/**
 * \file GuiWorkArea_Private.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Abdelrazak Younes
 *
 * Full author contact details are available in file CREDITS.
 */

#ifndef WORKAREA_PRIVATE_H
#define WORKAREA_PRIVATE_H

#include "FuncRequest.h"
#include "ScrollRaster.h"
#include "WheelScroll.h"

#include "support/FileName.h"
#include "support/Timeout.h"

#include <QCursor>
#include <QMouseEvent>
#include <QElapsedTimer>
#include <QTimer>

namespace lyx {

namespace frontend {

class GuiCompleter;
class GuiPainter;
class GuiView;
class GuiWorkArea;
class ViewportFrameClock;

/// for emulating triple click
class DoubleClick {
public:
	///
	DoubleClick() : state(Qt::NoButton), active(false) {}
	///
	DoubleClick(QMouseEvent * e) : state(e->button()), active(true) {}
	///
	bool operator==(QMouseEvent const & e) { return state == e.button(); }
	///
public:
	///
	Qt::MouseButton state;
	///
	bool active;
};

/** Qt only emits mouse events when the mouse is being moved, but
 *  we want to generate 'pseudo' mouse events when the mouse button is
 *  pressed and the mouse cursor is below the bottom, or above the top
 *  of the work area. In this way, we'll be able to continue scrolling
 *  (and selecting) the text.
 *
 *  This class stores all the parameters needed to make this happen.
 */
class SyntheticMouseEvent
{
public:
	SyntheticMouseEvent();

	FuncRequest cmd;
	Timeout timeout;
	bool restart_timeout;
};


/**
 * Implementation of the work area (buffer view GUI)
*/

struct GuiWorkArea::Private
{
	///
	Private(GuiWorkArea *);

	///
	~Private();

	///
	void dispatch(FuncRequest const & cmd0);
	/// Make caret visible and signal that its geometry needs to be updated
	void resetCaret();
	/// recompute the shape and position of the caret
	void updateCaretGeometry();
	/// show the caret if it is not visible
	void showCaret();
	/// hide the caret if it is visible
	void hideCaret();
	/* Draw the caret. Parameter \c horiz_offset is not 0 when there
	 * has been horizontal scrolling in current row
	 */
	void drawCaret(QPainter & painter, int horiz_offset) const;
	/// virtual preedits can require vertical offset when contines to next row
	void drawCaret(QPainter & painter, int horiz_offset, int vert_offset) const;
	/// Set the range and value of the scrollbar and connect to its valueChanged
	/// signal.
	void updateScrollbar();
	/// Change the cursor when the mouse hovers over a clickable inset
	void updateCursorShape();
	/// Keep the native pointer stable across mouse moves and link hovers.
	QCursor text_pointer_{Qt::IBeamCursor};
	qreal pointer_ratio_ = 0;
	bool pointer_dark_ = false;

	/// Paint preedit text provided by the platform input method
	void paintPreeditText(GuiPainter & pain);

	/// Prepare screen for next painting
	void resetScreen();
	/// Where painting takes place
	QPaintDevice * screenDevice();
	/// Put backingstore to screen if necessary
	void updateScreen(QRectF const & rc);

	///
	GuiWorkArea * p = nullptr;
	///
	BufferView * buffer_view_ = nullptr;
	///
	GuiView * lyx_view_ = nullptr;

	/// Do we need an intermediate image when painting (for now macOS and Wayland)
	bool use_backingstore_ = false;
	///
	QImage screen_;

	/// is the caret currently displayed
	bool caret_visible_ = false;
	///
	bool needs_caret_geometry_update_ = true;
	///
	QTimer caret_timeout_;
	/// Remaining document pixels for the Windows wheel animation.
	double smooth_scroll_pending_ = 0.0;
	/// One transient native-pixel cache, released when scrolling stops.
	ScrollRaster scroll_raster_;
	double wheel_zoom_pending_ = 0.0;
	/// Coalesce hover transitions while content moves under the pointer.
	QTimer scroll_hover_;
	/// Precision gestures have a shorter, bounded response than mouse wheels.
	WheelScrollSequence wheel_sequence_;
	/// Drives wheel animation from the current window's presentation clock.
	ViewportFrameClock * smooth_scroll_timer_ = nullptr;
	/// Monotonic clock used to keep animation speed stable when frames are late.
	QElapsedTimer smooth_scroll_clock_;
	/// Timestamp of the latest generated animation frame.
	qint64 smooth_scroll_last_frame_ms_ = 0;
	/// A scroll has already refreshed positions and moved the retained pixels.
	bool scroll_paint_ = false;

	///
	SyntheticMouseEvent synthetic_mouse_event_;
	///
	DoubleClick dc_event_;

	///
	bool need_resize_ = false;

	/// an instance of GuiInputMethod class
	GuiInputMethod * im_ = nullptr;
	/// system input method
	QInputMethod * sys_im_ = QGuiApplication::inputMethod();
	/// response to input method query
	QVariant im_query_response_;
	/// whether input method query is responded
	bool im_query_responded_ = false;
	/// the current preedit text of the input method
	docstring preedit_string_;
	/// Number of lines used by preedit text
	int preedit_lines_ = 1;
	/// the attributes of the preedit text
	QList<QInputMethodEvent::Attribute> preedit_attr_;
	/// geometry of the input item
	QRectF item_rect_;
	/// transformation from input item coordinates to the working area
	QTransform item_trans_;
	/// whether item_rect_ and item_trans need to be reset
	bool item_geom_needs_reset_ = false;
	/// for debug
	//QLocale::Language im_lang_ = QLocale::AnyLanguage;

	/// Ratio between physical pixels and device-independent pixels
	/// We save the last used value to detect changes of the
	/// current pixel_ratio of the viewport.
	double last_pixel_ratio_ = 1.0;
	int last_body_zoom_ = 0;
	///
	GuiCompleter * completer_;

	/// Special mode in which Esc and Enter (with or without Shift)
	/// are ignored
	bool dialog_mode_ = false;
	/// store the name of the context menu when the mouse is
	/// pressed. This is used to get the correct context menu
	/// when the menu is actually shown (after releasing on Windows)
	/// and after the DEPM has done its job.
	std::string context_menu_name_;

	/// stuff related to window title
	///
	support::FileName file_name_;
	///
	bool shell_escape_ = false;
	///
	bool read_only_ = false;
	///
	docstring vc_status_;
	///
	bool clean_ = true;
	///
	bool externally_modified_ = false;

}; // GuiWorkArea

} // namespace frontend
} // namespace lyx

#endif // WORKAREA_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

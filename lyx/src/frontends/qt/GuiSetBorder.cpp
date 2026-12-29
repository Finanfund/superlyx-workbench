/**
 * \file GuiSetBorder.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Edwin Leuven
 * \author John Levon
 * \author Jürgen Spitzmüller
 *
 * Full author contact details are available in file CREDITS.
 */

#include <config.h>

#include "GuiSetBorder.h"

#include "support/debug.h"

#include <QPainter>
#include <QMouseEvent>
#include <QPaintEvent>


GuiSetBorder::GuiSetBorder(QWidget * parent, Qt::WindowFlags fl)
	: QWidget(parent, fl)
{
	bwidth = 75;
	bheight = 75;
	corner_length = bwidth / 10;
	margin = bheight / 10;

	setMinimumSize(bwidth, bheight);
	setMaximumSize(bwidth, bheight);
}


void GuiSetBorder::paintEvent(QPaintEvent * e)
{
	QWidget::paintEvent(e);
	QPainter painter(this);
	painter.fillRect(rect(), Qt::white);
	drawCorners(painter);
	if (left_.drawn)
		drawLeft(painter, left_.set);
	if (right_.drawn)
		drawRight(painter, right_.set);
	if (top_.drawn)
		drawTop(painter, top_.set);
	if (bottom_.drawn)
		drawBottom(painter, bottom_.set);
	if (top_trim_left_.drawn)
		drawTopLeftTrim(painter, top_trim_left_.set);
	if (top_trim_right_.drawn)
		drawTopRightTrim(painter, top_trim_right_.set);
	if (bottom_trim_left_.drawn)
		drawBottomLeftTrim(painter, bottom_trim_left_.set);
	if (bottom_trim_right_.drawn)
		drawBottomRightTrim(painter, bottom_trim_right_.set);
}


void GuiSetBorder::drawCorners(QPainter & paint) const
{
	paint.setPen(Qt::black);

	// Draw the corner marks
	paint.drawLine(margin + corner_length, margin,
		       margin + corner_length, margin + corner_length);
	paint.drawLine(bwidth - (margin + corner_length), margin,
		       bwidth - (margin + corner_length), margin + corner_length);

	paint.drawLine(margin, margin + corner_length,
		       margin + corner_length, margin + corner_length);
	paint.drawLine(margin, bheight - (margin + corner_length),
		       margin + corner_length, bheight - (margin + corner_length));

	paint.drawLine(margin + corner_length ,bheight - margin,
		       margin + corner_length ,bheight - (margin + corner_length));
	paint.drawLine(bwidth - (margin + corner_length), bheight - margin,
		       bwidth - (margin + corner_length), bheight - (margin + corner_length));

	paint.drawLine(bheight - margin, margin+corner_length,
		       bheight - (margin + corner_length), margin + corner_length);
	paint.drawLine(bheight - margin, bheight - (margin + corner_length),
		       bheight - (margin + corner_length),bheight - (margin + corner_length));
}


void GuiSetBorder::mousePressEvent(QMouseEvent * e)
{
#if (QT_VERSION >= QT_VERSION_CHECK(6, 0, 0))
	if (e->position().y() > e->position().x()) {
		if (e->position().y() < height() - e->position().x()) {
#else
	if (e->y() > e->x()) {
		if (e->y() < height() - e->x()) {
#endif
			if (left_.enabled) {
				setLeft(left_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				leftSet();
			}
		} else {
#if (QT_VERSION >= QT_VERSION_CHECK(6, 0, 0))
			if (bottom_trim_left_.enabled && e->position().x() < margin + 4 + 2 * corner_length) {
#else
			if (bottom_trim_left_.enabled && e->x() < margin + 4 + 2 * corner_length) {
#endif
				setBottomLeftTrim(bottom_trim_left_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				bottomLTSet();
#if (QT_VERSION >= QT_VERSION_CHECK(6, 0, 0))
			} else if (bottom_trim_right_.enabled && e->position().x() > bwidth - margin - 2 * corner_length - 4) {
#else
			} else if (bottom_trim_right_.enabled && e->x() > bwidth - margin - 2 * corner_length - 4) {
#endif
					setBottomRightTrim(bottom_trim_right_.set == LINE_SET ? LINE_UNSET : LINE_SET);
					// emit signal
					bottomRTSet();
			} else if (bottom_.enabled) {
				setBottom(bottom_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				bottomSet();
			}
		}
	} else {
#if (QT_VERSION >= QT_VERSION_CHECK(6, 0, 0))
		if (e->position().y() < height() - e->position().x()) {
			if (top_trim_left_.enabled && e->position().x() < margin + 4 + 2 * corner_length) {
#else
		if (e->y() < height() - e->x()) {
			if (top_trim_left_.enabled && e->x() < margin + 4 + 2 * corner_length) {
#endif
				setTopLeftTrim(top_trim_left_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				topLTSet();
#if (QT_VERSION >= QT_VERSION_CHECK(6, 0, 0))
			} else if (top_trim_right_.enabled && e->position().x() > bwidth - margin - 2 * corner_length - 4) {
#else
			} else if (top_trim_right_.enabled && e->x() > bwidth - margin - 2 * corner_length - 4) {
#endif
					setTopRightTrim(top_trim_right_.set == LINE_SET ? LINE_UNSET : LINE_SET);
					// emit signal
					topRTSet();
			} else if (top_.enabled) {
				setTop(top_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				topSet();
			}
		} else {
			if (right_.enabled) {
				setRight(right_.set == LINE_SET ? LINE_UNSET : LINE_SET);
				// emit signal
				rightSet();
			}
		}
	}
	update();
	// emit signal
	clicked();
}


void GuiSetBorder::drawLine(QPainter & paint, QColor const & col, int x, int y, int x2, int y2) const
{
	QPen p = paint.pen();
	p.setWidth(2);
	p.setColor(col);
	paint.setPen(p);
	paint.drawLine(x, y, x2, y2);
}


void GuiSetBorder::drawLeft(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!left_.enabled)
		col = QColor(Qt::lightGray);
	drawLine(paint, col, margin + corner_length, margin + corner_length + 2,
		 margin + corner_length, bheight - margin - corner_length - 1);
}


void GuiSetBorder::drawRight(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!right_.enabled)
		col = QColor(Qt::lightGray);
	drawLine(paint, col, bheight - margin - corner_length + 1, margin + corner_length + 2,
		 bheight - margin - corner_length + 1, bheight - margin - corner_length - 1);
}


void GuiSetBorder::drawTop(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!top_.enabled)
		col = QColor(Qt::lightGray);
	int const lt = (top_trim_left_.enabled) ? corner_length + 4 : 0;
	int const rt = (top_trim_right_.enabled) ? corner_length + 4 : 0;
	drawLine(paint, col, margin + corner_length + 2 + lt, margin + corner_length,
		 bwidth - margin - corner_length - 1 - rt, margin + corner_length);
}


void GuiSetBorder::drawTopLeftTrim(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!top_trim_left_.enabled)
		col = QColor(Qt::white);
	int const lt = corner_length;
	if (top_trim_left_.enabled)
		drawLine(paint, col, margin + corner_length + 2, margin + corner_length,
			 margin + corner_length + 2 + lt, margin + corner_length);
}


void GuiSetBorder::drawTopRightTrim(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!top_trim_right_.enabled)
		col = QColor(Qt::white);
	int const rt = corner_length;
	if (top_trim_right_.enabled)
		drawLine(paint, col, bwidth - margin - corner_length - 1 - rt, margin + corner_length,
			bwidth - margin - corner_length - 1, margin + corner_length);
}


void GuiSetBorder::drawBottom(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!bottom_.enabled)
		col = QColor(Qt::lightGray);
	int const lt = (bottom_trim_left_.enabled) ? corner_length + 4 : 0;
	int const rt = (bottom_trim_right_.enabled) ? corner_length + 4 : 0;
	drawLine(paint, col, margin + corner_length + 2 + lt, bwidth - margin - corner_length + 1,
		 bwidth - margin - corner_length - 1 - rt, bwidth - margin - corner_length + 1);
}


void GuiSetBorder::drawBottomLeftTrim(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!bottom_trim_left_.enabled)
		col = QColor(Qt::white);
	int const lt = corner_length;
	if (bottom_trim_left_.enabled)
		drawLine(paint, col, margin + corner_length + 2, bwidth - margin - corner_length + 1,
			 margin + corner_length + 2 + lt, bwidth - margin - corner_length + 1);
}


void GuiSetBorder::drawBottomRightTrim(QPainter & paint, BorderState draw) const
{
	QColor col;
	switch (draw) {
	case LINE_SET:
		col = Qt::black;
		break;
	case LINE_UNSET:
		col = Qt::white;
		break;
	case LINE_UNDECIDED:
	case LINE_UNDEF:
		col = Qt::lightGray;
		break;
	}
	if (!bottom_trim_right_.enabled)
		col = QColor(Qt::white);
	int const rt = corner_length;
	if (bottom_trim_right_.enabled)
		drawLine(paint, col, bwidth - margin - corner_length - 1 - rt, bwidth - margin - corner_length + 1,
			 bwidth - margin - corner_length - 1, bwidth - margin - corner_length + 1);
}


void GuiSetBorder::setLeftEnabled(bool enabled)
{
	left_.enabled = enabled;
	left_.drawn = true;
	update();
}


void GuiSetBorder::setRightEnabled(bool enabled)
{
	right_.enabled = enabled;
	right_.drawn = true;
	update();
}


void GuiSetBorder::setTopEnabled(bool enabled)
{
	top_.enabled = enabled;
	top_.drawn = true;
	update();
}


void GuiSetBorder::setBottomEnabled(bool enabled)
{
	bottom_.enabled = enabled;
	bottom_.drawn = true;
	update();
}


void GuiSetBorder::setTopLeftTrimEnabled(bool enabled)
{
	top_trim_left_.enabled = enabled;
	top_trim_left_.drawn = true;
	top_.drawn = true;
	update();
}


void GuiSetBorder::setTopRightTrimEnabled(bool enabled)
{
	top_trim_right_.enabled = enabled;
	top_trim_right_.drawn = true;
	top_.drawn = true;
	update();
}


void GuiSetBorder::setBottomLeftTrimEnabled(bool enabled)
{
	bottom_trim_left_.enabled = enabled;
	bottom_trim_left_.drawn = true;
	bottom_.drawn = true;
	update();
}


void GuiSetBorder::setBottomRightTrimEnabled(bool enabled)
{
	bottom_trim_right_.enabled = enabled;
	bottom_trim_right_.drawn = true;
	bottom_.drawn = true;
	update();
}


void GuiSetBorder::setLeft(BorderState border)
{
	left_.set = border;
	left_.drawn = true;
	update();
}


void GuiSetBorder::setRight(BorderState border)
{
	right_.set = border;
	right_.drawn = true;
	update();
}


void GuiSetBorder::setTop(BorderState border)
{
	top_.set = border;
	top_.drawn = true;
	update();
}


void GuiSetBorder::setBottom(BorderState border)
{
	bottom_.set = border;
	bottom_.drawn = true;
	update();
}


void GuiSetBorder::setTopLeftTrim(BorderState border)
{
	top_trim_left_.set = border;
	top_trim_left_.drawn = true;
	update();
}


void GuiSetBorder::setTopRightTrim(BorderState border)
{
	top_trim_right_.set = border;
	top_trim_right_.drawn = true;
	update();
}


void GuiSetBorder::setBottomLeftTrim(BorderState border)
{
	bottom_trim_left_.set = border;
	bottom_trim_left_.drawn = true;
	update();
}

void GuiSetBorder::setBottomRightTrim(BorderState border)
{
	bottom_trim_right_.set = border;
	bottom_trim_right_.drawn = true;
	update();
}


void GuiSetBorder::setAll(BorderState border)
{
	setLeft(border);
	setRight(border);
	setTop(border);
	setBottom(border);
	setTopLeftTrim(border);
	setTopRightTrim(border);
	setBottomLeftTrim(border);
	setBottomRightTrim(border);
}


GuiSetBorder::BorderState GuiSetBorder::getLeft()
{
	return left_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getRight()
{
	return right_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getTop()
{
	return top_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getBottom()
{
	return bottom_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getTopLeftTrim()
{
	return top_trim_left_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getTopRightTrim()
{
	return top_trim_right_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getBottomLeftTrim()
{
	return bottom_trim_left_.set;
}


GuiSetBorder::BorderState GuiSetBorder::getBottomRightTrim()
{
	return bottom_trim_right_.set;
}

#include "moc_GuiSetBorder.cpp"

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

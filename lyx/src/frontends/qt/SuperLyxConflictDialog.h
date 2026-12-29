// -*- C++ -*-

#ifndef SUPERLYXCONFLICTDIALOG_H
#define SUPERLYXCONFLICTDIALOG_H

#include <QDialog>
#include <QJsonObject>

#include <functional>
#include <memory>

class QByteArray;

namespace lyx {
namespace frontend {

class SuperLyxConflictDialog : public QDialog {
public:
	using MediaCompletion = std::function<void(QByteArray const &, QString const &)>;
	using MediaLoader = std::function<void(QString const &, QString const &, MediaCompletion)>;

	SuperLyxConflictDialog(QJsonObject const & payload, QJsonObject const & metadata,
		QWidget * parent = nullptr, MediaLoader mediaLoader = {});
	~SuperLyxConflictDialog() override;

	QJsonObject submission() const;

private:
	class Impl;
	std::unique_ptr<Impl> impl_;
};

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

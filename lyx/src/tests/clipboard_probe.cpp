/** Native clipboard fixture utility. Licence: see COPYING.
 *  Used by scripts/Test-Clipboard.mjs; never linked into LyX.
 */
#include <QGuiApplication>
#include <QClipboard>
#include <QMimeData>
#include <QJsonDocument>
#include <QJsonObject>
#include <QFile>
#include <QImage>
#include <QBuffer>
#include <QTimer>
#include <iostream>

#ifdef Q_OS_WIN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <ole2.h>
#endif

int main(int argc, char ** argv)
{
	QGuiApplication app(argc, argv);
	QStringList args = app.arguments();
#ifdef Q_OS_WIN
	if (args.size() == 5 && args[1] == "command") {
		auto connect = [](QString const & name, DWORD access) {
			HANDLE handle = INVALID_HANDLE_VALUE;
			for (int attempt = 0; attempt < 100 && handle == INVALID_HANDLE_VALUE; ++attempt) {
				handle = CreateFileW(reinterpret_cast<LPCWSTR>(name.utf16()), access,
					0, nullptr, OPEN_EXISTING, 0, nullptr);
				if (handle == INVALID_HANDLE_VALUE) {
					if (GetLastError() == ERROR_PIPE_BUSY)
						WaitNamedPipeW(reinterpret_cast<LPCWSTR>(name.utf16()), 1000);
					else
						Sleep(100);
				}
			}
			return handle;
		};
		HANDLE out = connect(args[2] + ".out", GENERIC_READ);
		HANDLE in = connect(args[2] + ".in", GENERIC_WRITE);
		if (out == INVALID_HANDLE_VALUE || in == INVALID_HANDLE_VALUE)
			return 6;
		QString const client = "clipboard-test-" + QString::number(QCoreApplication::applicationPid());
		QByteArray const command = ("LYXCMD:" + client + ":" + args[3] + ":" + args[4] + "\n").toUtf8();
		DWORD written = 0;
		bool const sent = WriteFile(in, command.data(), command.size(), &written, nullptr);
		CloseHandle(in);
		if (!sent)
			return 7;
		for (int attempt = 0; attempt < 100; ++attempt) {
			QByteArray response;
			char bytes[8192];
			DWORD count = 0;
			while (ReadFile(out, bytes, sizeof(bytes), &count, nullptr) && count) {
				response.append(bytes, count);
				if (response.contains('\n'))
					break;
			}
			CloseHandle(out);
			QByteArray const info = ("INFO:" + client + ":" + args[3] + ":").toUtf8();
			QByteArray const error = ("ERROR:" + client + ":" + args[3] + ":").toUtf8();
			if (response.contains(info) || response.contains(error)) {
				std::cout << response.constData();
				return response.contains(info) ? 0 : 8;
			}
			// The server broadcasts each reply to several output pipe instances.
			// Drain stale replies without ever resending a mutating command.
			out = connect(args[2] + ".out", GENERIC_READ);
			if (out == INVALID_HANDLE_VALUE)
				return 9;
		}
		CloseHandle(out);
		return 10;
	}
#endif
	if (args.size() != 3)
		return 2;
	QFile file(args[2]);
	if (args[1] == "read") {
		QMimeData const * data = app.clipboard()->mimeData();
		if (!data || !file.open(QIODevice::WriteOnly))
			return 3;
		QJsonObject formats;
		for (QString const & format : data->formats())
			formats[format] = QString::fromLatin1(data->data(format).toBase64());
		QJsonObject result;
		result["formats"] = formats;
		result["text"] = data->text();
		result["html"] = data->html();
		result["hasImage"] = data->hasImage();
		if (data->hasImage()) {
			QImage const image = app.clipboard()->image();
			QByteArray bytes;
			QBuffer buffer(&bytes);
			buffer.open(QIODevice::WriteOnly);
			image.save(&buffer, "PNG");
			result["png"] = QString::fromLatin1(bytes.toBase64());
		}
		file.write(QJsonDocument(result).toJson());
		return 0;
	}
	if (args[1] != "write" || !file.open(QIODevice::ReadOnly))
		return 4;
	QJsonParseError error;
	QJsonDocument const json = QJsonDocument::fromJson(file.readAll(), &error);
	if (error.error != QJsonParseError::NoError || !json.isObject())
		return 5;
	QJsonObject const value = json.object();
	auto * data = new QMimeData;
	QJsonObject const formats = value["formats"].toObject();
	for (auto it = formats.begin(); it != formats.end(); ++it)
		data->setData(it.key(), QByteArray::fromBase64(it.value().toString().toLatin1()));
	if (value.contains("text"))
		data->setText(value["text"].toString());
	if (value.contains("html") && !value["html"].toString().isEmpty())
		data->setHtml(value["html"].toString());
	if (value.contains("png"))
		data->setImageData(QImage::fromData(QByteArray::fromBase64(value["png"].toString().toLatin1()), "PNG"));
	if (value.contains("image"))
		data->setImageData(QImage(value["image"].toString()));
	app.clipboard()->setMimeData(data);
	// Let the Windows clipboard owner answer delayed rendering requests before
	// this short-lived fixture exits. It must not leave an empty OLE clipboard.
	QTimer::singleShot(150, &app, &QCoreApplication::quit);
	app.exec();
#ifdef Q_OS_WIN
	if (FAILED(OleFlushClipboard()))
		return 11;
#endif
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

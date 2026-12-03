//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"syscall/js"

	"github.com/zc310/ofd/pkg/analyzer"
	"github.com/zc310/ofd/pkg/creator"
	webreader "github.com/zc310/ofd/pkg/reader"
	reporting "github.com/zc310/ofd/pkg/report"
	"github.com/zc310/ofd/pkg/validator"
	validationreport "github.com/zc310/ofd/pkg/validator/report"
)

// exportReportDocument 复用库侧报告版式，字体只从浏览器已注册的数据中读取。
func (a *wasmApp) exportReportDocument(_ js.Value, args []js.Value) any {
	request, err := requiredObject(args, "exportReportDocument")
	if err != nil {
		return errorValue(err)
	}
	id, err := optionalUint64(request, "reportId")
	if err != nil {
		return errorValue(err)
	}
	format := normalizeFormat(optionalString(request, "format"))
	if format != "ofd" && format != "pdf" && format != "xlsx" {
		return errorValue(fmt.Errorf("不支持的报告文档格式 %q", format))
	}
	var build func(context.Context, string) (*creator.Document, error)
	var writeXLSX func(io.Writer) error
	var name string
	switch optionalString(request, "kind") {
	case "validate":
		report, ok := a.peekReport(id)
		if !ok {
			return errorValue(errors.New("校验报告不存在或已被新报告替换"))
		}
		name = "validation." + format
		build = func(ctx context.Context, font string) (*creator.Document, error) {
			return validationreport.Build(ctx, report, validationreport.Options{Font: font})
		}
		writeXLSX = func(w io.Writer) error { return validator.RenderXLSX(w, report) }
	case "analyze":
		report, ok := a.peekAnalysis(id)
		if !ok {
			return errorValue(errors.New("分析报告不存在或已被新报告替换"))
		}
		name = "analysis." + format
		build = func(ctx context.Context, font string) (*creator.Document, error) {
			return analyzer.BuildReport(ctx, report, analyzer.DocumentOptions{Font: font})
		}
		writeXLSX = func(w io.Writer) error { return analyzer.RenderXLSX(w, report) }
	default:
		return errorValue(errors.New("报告类型必须为 validate 或 analyze"))
	}
	family := strings.TrimSpace(optionalString(request, "font"))
	return a.startOutputStream(args, func(ctx context.Context, job *wasmJob) (js.Value, error) {
		job.report(convertProgress{Phase: "rendering"})
		writer := newChunkWriter(job)
		mime := "application/ofd"
		var err error
		if format == "xlsx" {
			mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
			err = writeXLSX(writer)
		} else {
			path, release, fontErr := a.mountReportFont(family)
			if fontErr != nil {
				return js.Undefined(), fontErr
			}
			defer release()
			document, buildErr := build(ctx, path)
			if buildErr != nil {
				return js.Undefined(), buildErr
			}
			if format == "pdf" {
				mime = "application/pdf"
				err = reporting.WritePDF(ctx, writer, document)
			} else {
				err = reporting.WriteOFD(ctx, writer, document)
			}
		}
		if err != nil {
			return js.Undefined(), err
		}
		if err := writer.finish(); err != nil {
			return js.Undefined(), err
		}
		job.report(convertProgress{Phase: "done"})
		return objectValue(map[string]any{"name": name, "mime": mime, "size": writer.written}), nil
	})
}

// 上游报告接口接收字体路径；临时只读挂载让它在浏览器内使用相同的排版实现。
// 未指定字体时逐个检查，跳过仅含西文的字体；失败或取消也会释放挂载。
func (a *wasmApp) mountReportFont(family string) (string, func(), error) {
	families := []string{family}
	if family == "" {
		a.mu.Lock()
		families = make([]string, 0, len(a.fonts))
		for _, font := range a.fonts {
			families = append(families, font.family)
		}
		a.mu.Unlock()
	}
	for _, candidate := range families {
		data, ok := webreader.FallbackFontData(candidate)
		if !ok || len(data) == 0 {
			if family != "" {
				return "", nil, fmt.Errorf("字体族 %q 未注册，请在右上角「字体」中注册中文字体", family)
			}
			continue
		}
		input := js.Global().Get("Uint8Array").New(len(data))
		js.CopyBytesToJS(input, data)
		mount := js.Global().Get("toolboxCompareFS").Call("mountFont", input)
		release := func() { mount.Call("release") }
		path := mount.Get("paths").Index(0).String()
		if _, err := reporting.LoadFont(path); err != nil {
			release()
			if family != "" {
				return "", nil, fmt.Errorf("报告字体 %q 不可用：%w", family, err)
			}
			continue
		}
		return path, release, nil
	}
	return "", nil, errors.New("导出 OFD/PDF 报告需要中文字体，请先在右上角「字体」中注册 TTF、OTF 或 TTC 字体")
}

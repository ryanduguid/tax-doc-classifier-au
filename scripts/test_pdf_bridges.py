"""Fast bridge contracts using library doubles; no models or PDF dependencies needed."""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
import json
import math
from pathlib import Path
import runpy
import socket
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import MagicMock, Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pdf_limits import check_file, check_page_count, check_render_size, check_geometry


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


native = load("extract-au")
paddle = load("extract-paddle")


def document(width=595, height=842, count=1):
    page = MagicMock()
    page.get_size.return_value = (width, height)
    doc = MagicMock()
    doc.__len__.return_value = count
    doc.__getitem__.return_value = page
    doc.__enter__.return_value = doc
    return doc, page


class Limits(unittest.TestCase):
    def test_page_count_bounds(self):
        for n in (0, -1, 501, True, 1.5):
            with self.subTest(n=n), self.assertRaises(ValueError):
                check_page_count(n)
        check_page_count(500)

    def test_pixel_bounds_and_non_finite_dimensions(self):
        check_render_size(2500, 2000, 2)
        for size in ((2501, 2000, 2), (5001, 1, 2), (0, 100, 2), (math.nan, 1, 2), (1, math.inf, 2)):
            with self.subTest(size=size), self.assertRaises(ValueError):
                check_render_size(*size)

    def test_later_oversized_page_blocks_all_rendering(self):
        doc, first = document(count=2)
        _, large = document(5001, 1)
        doc.__getitem__.side_effect = [first, large]
        with self.assertRaises(ValueError):
            check_geometry(doc, [1, 2], 2)
        first.render.assert_not_called()
        large.render.assert_not_called()
        first.close.assert_called_once()
        large.close.assert_called_once()

    def test_selected_pages_are_validated_before_opening(self):
        doc, page = document(count=2)
        for pages in ([], [0], [3], [True], [1, 1], [2, 1]):
            with self.subTest(pages=pages), self.assertRaises(ValueError):
                check_geometry(doc, pages, 2)
        doc.__getitem__.assert_not_called()

    def test_file_bounds_without_large_allocations(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "large.pdf"
            with file.open("wb") as stream:
                stream.truncate(50 * 1024 * 1024 + 1)
            with self.assertRaises(ValueError):
                check_file(file)
            with self.assertRaises(ValueError):
                check_file(folder)


class NativeBridge(unittest.TestCase):
    def setUp(self):
        self.runtime = NS(classify_pdf=Mock(return_value=NS(page_count=1)),
            extract_pages_markdown=Mock(), process_pdf_with_ocr=Mock())

    def test_preflight_precedes_extraction(self):
        self.runtime.classify_pdf.return_value.page_count = 501
        with patch.dict(sys.modules, {"pdf_inspector": self.runtime}), patch.object(native, "check_file"):
            with self.assertRaises(ValueError):
                native.extract("fixture.pdf", False)
        self.runtime.extract_pages_markdown.assert_not_called()
        self.runtime.process_pdf_with_ocr.assert_not_called()

    def test_native_page_number_and_warning_mapping(self):
        self.runtime.extract_pages_markdown.return_value = NS(pages=[
            NS(page=0, markdown="Tax invoice", needs_ocr=False, ocr_reason=None),
            NS(page=1, markdown="", needs_ocr=True, ocr_reason="image_only")])
        with patch.dict(sys.modules, {"pdf_inspector": self.runtime}), patch.object(native, "check_file"):
            rows = native.extract("fixture.pdf", False)
        self.assertEqual([r["page"] for r in rows], [1, 2])
        self.assertEqual(rows[1]["warnings"], ["image_only"])
        self.assertEqual(rows[1]["extraction"], "needs_ocr")

    def test_ocr_geometry_precedes_runtime_and_uses_offline_mode(self):
        doc, _ = document()
        self.runtime.process_pdf_with_ocr.return_value = NS(pages=[NS(page_number=1, markdown="Read text",
            provenance=NS(hosted_recommended=False, source="ocr", warnings=["check_quality"]))])
        with patch.dict(sys.modules, {"pdf_inspector": self.runtime, "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}), patch.object(native, "check_file"):
            rows = native.extract("fixture.pdf", True)
        self.runtime.process_pdf_with_ocr.assert_called_once_with("fixture.pdf", offline=True, dpi=200,
                                                                hosted_recommendation_confidence=0.9)
        self.assertEqual(rows[0]["ocrEngine"], "pdf-inspector-pp-ocrv6-small")
        self.assertEqual(rows[0]["warnings"], ["check_quality"])

    def test_ocr_preflight_rejects_a_changed_page_count(self):
        doc, _ = document(count=2)
        with (
            patch.dict(sys.modules, {
                "pdf_inspector": self.runtime,
                "pypdfium2": NS(PdfDocument=Mock(return_value=doc)),
            }),
            patch.object(native, "check_file"),
            self.assertRaisesRegex(ValueError, "PDF page count changed during preflight"),
        ):
            native.extract("fixture.pdf", True)
        self.runtime.process_pdf_with_ocr.assert_not_called()

    def test_oversized_geometry_never_reaches_ocr(self):
        doc, page = document(width=20000)
        with patch.dict(sys.modules, {"pdf_inspector": self.runtime, "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}), patch.object(native, "check_file"):
            with self.assertRaises(ValueError):
                native.extract("fixture.pdf", True)
        self.runtime.process_pdf_with_ocr.assert_not_called()
        page.render.assert_not_called()


class PaddleBridge(unittest.TestCase):
    def test_batch_loads_once_and_isolates_document_failures(self):
        jobs = [{"file": name, "pages": [1]} for name in ("a.pdf", "b.pdf", "c.pdf")]
        with patch.object(paddle, "load_pipeline", return_value="pipeline") as load_model, patch.object(paddle, "extract", side_effect=[[{"page": 1}], ValueError("private"), [{"page": 1}]]) as extract:
            result = paddle.extract_batch(jobs, "models")
        load_model.assert_called_once_with("models")
        self.assertEqual(result, [[{"page": 1}], None, [{"page": 1}]])
        self.assertEqual(extract.call_args_list[-1].args, ("c.pdf", [1], "pipeline"))

    def test_invalid_batch_never_loads_models(self):
        cases = [[], [{}], [{"file": "a", "pages": [True]}], [{"file": "a", "pages": [2, 1]}],
            [{"file": "a", "pages": list(range(1, 502))}], [{"file": "a", "pages": [1]}] * 51]
        with patch.object(paddle, "load_pipeline") as load_model:
            for jobs in cases:
                with self.subTest(jobs=len(jobs)), self.assertRaises(ValueError):
                    paddle.extract_batch(jobs, "models")
            load_model.assert_not_called()

    def test_missing_models_refuse_before_import_and_block_python_networking(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(paddle.os, "environ", {}), patch.object(socket, "create_connection"), patch.object(socket.socket, "connect"), patch.object(socket.socket, "connect_ex"):
            with self.assertRaisesRegex(ValueError, "model file"):
                paddle.load_pipeline(folder)
            with self.assertRaisesRegex(RuntimeError, "disabled"):
                socket.create_connection(("example.invalid", 443))

    def test_paddle_confidence_mapping_and_cleanup(self):
        doc, page = document()
        pipeline = Mock()
        pipeline.predict.return_value = [NS(json={"res": {"rec_texts": ["Tax invoice", "GST 10\nTotal 110", "Footer"], "rec_scores": [0.99, 0.98, 0.3]}})]
        modules = {"numpy": NS(asarray=Mock(return_value=MagicMock())), "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}
        with patch.dict(sys.modules, modules), patch.object(paddle, "check_file"):
            rows = paddle.extract("fixture.pdf", [1], pipeline)
        self.assertEqual(rows[0]["ocrLineConfidence"], [0.99, 0.98, 0.98, 0.3])
        self.assertEqual(rows[0]["warnings"], ["paddle_low_confidence_lines"])
        page.render.return_value.close.assert_called_once()

    def test_paddle_render_failure_closes_page(self):
        doc, page = document()
        page.render.side_effect = RuntimeError("private")
        modules = {"numpy": NS(), "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}
        with patch.dict(sys.modules, modules), patch.object(paddle, "check_file"):
            with self.assertRaises(RuntimeError):
                paddle.extract("fixture.pdf", [1], Mock())
        self.assertEqual(page.close.call_count, 2)  # Preflight handle and rendering handle.

    def test_paddle_rejects_missing_or_invalid_recognition_results(self):
        for results in ([], [NS(json={"res": {"rec_texts": ["text"], "rec_scores": []}})],
                [NS(json={"res": {"rec_texts": ["text"], "rec_scores": [math.nan]}})]):
            doc, page = document()
            pipeline = Mock()
            pipeline.predict.return_value = results
            modules = {"numpy": NS(asarray=Mock(return_value=MagicMock())), "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}
            with self.subTest(results=len(results)), patch.dict(sys.modules, modules), patch.object(paddle, "check_file"):
                with self.assertRaises(ValueError):
                    paddle.extract("fixture.pdf", [1], pipeline)
            page.render.return_value.close.assert_called_once()

    def test_empty_paddle_text_stays_flagged(self):
        doc, _ = document()
        pipeline = Mock()
        pipeline.predict.return_value = [NS(json={"res": {"rec_texts": [], "rec_scores": []}})]
        modules = {"numpy": NS(asarray=Mock(return_value=MagicMock())), "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}
        with patch.dict(sys.modules, modules), patch.object(paddle, "check_file"):
            rows = paddle.extract("fixture.pdf", [1], pipeline)
        self.assertEqual(rows[0]["text"], "")
        self.assertEqual(rows[0]["warnings"], ["paddle_ocr_requires_review"])
        self.assertEqual(rows[0]["ocrLineConfidence"], [0.0])

    def test_paddle_geometry_rejects_before_prediction(self):
        doc, page = document(width=20000)
        pipeline = Mock()
        with patch.dict(sys.modules, {"numpy": NS(), "pypdfium2": NS(PdfDocument=Mock(return_value=doc))}), patch.object(paddle, "check_file"):
            with self.assertRaises(ValueError):
                paddle.extract("fixture.pdf", [1], pipeline)
        page.render.assert_not_called()
        pipeline.predict.assert_not_called()


class FixtureGenerator(unittest.TestCase):
    def setUp(self):
        self.canvases = [Mock() for _ in range(6)]
        self.create_canvas = Mock(side_effect=self.canvases)
        self.invoice, self.small, self.skewed, self.sideways = (Mock() for _ in range(4))
        self.invoice.rotate.side_effect = [self.skewed, self.sideways]
        self.invoice_draw, self.small_draw = Mock(), Mock()
        self.image = NS(new=Mock(side_effect=[self.invoice, self.small]), Resampling=NS(BICUBIC="bicubic"))
        pil = NS(
            Image=self.image,
            ImageDraw=NS(Draw=Mock(side_effect=[self.invoice_draw, self.small_draw])),
            ImageFont=NS(truetype=Mock()),
            ImageFilter=NS(GaussianBlur=Mock()),
        )
        self.root = Path(__file__).resolve().parent.parent / "eval" / "au" / "pdf"
        with (
            patch.dict(sys.modules, {
                "PIL": pil,
                "reportlab.pdfgen": NS(canvas=NS(Canvas=self.create_canvas)),
                "reportlab.lib.utils": NS(ImageReader=lambda raster: raster),
            }),
            patch.object(Path, "mkdir", autospec=True) as mkdir,
            redirect_stdout(StringIO()) as output,
        ):
            load("make-au-pdf-fixtures")
        mkdir.assert_called_once_with(self.root, exist_ok=True)
        self.assertEqual(output.getvalue(), "Created 6 synthetic PDF fixtures\n")

    def test_fixture_generator_builds_native_and_blank_pages(self):
        filenames = (
            "native-pack.pdf", "scan.pdf", "empty.pdf",
            "scan-skewed.pdf", "scan-sideways.pdf", "scan-small-print.pdf",
        )
        self.assertEqual(
            [Path(entry.args[0]) for entry in self.create_canvas.call_args_list],
            [self.root / name for name in filenames],
        )
        for entry in self.create_canvas.call_args_list:
            self.assertEqual(entry.kwargs, {"pagesize": (595, 842), "invariant": True})
        self.assertEqual([canvas.showPage.call_count for canvas in self.canvases], [3, 1, 1, 1, 1, 1])
        for canvas in self.canvases:
            canvas.save.assert_called_once()
        native_text = [entry.args[2] for entry in self.canvases[0].drawString.call_args_list]
        self.assertEqual(native_text.count("SYNTHETIC TEST DOCUMENT"), 3)
        self.assertEqual(self.canvases[2].method_calls, [call.showPage(), call.save()])

    def test_fixture_generator_places_each_raster(self):
        self.assertEqual(self.invoice.rotate.call_args_list, [
            call(3, resample="bicubic", fillcolor="white"), call(90, expand=True),
        ])
        self.invoice.save.assert_called_once_with(self.root / "scan-preview.png")
        self.assertEqual(self.image.new.call_args_list, [
            call("RGB", (1190, 1684), "white"), call("L", (2480, 3508), "white"),
        ])
        self.assertEqual(self.invoice_draw.text.call_count, 5)
        self.assertEqual(self.small_draw.text.call_count, 33)
        self.assertTrue(self.small_draw.text.call_args.args[1].startswith("30/09/2026 Card purchase "))
        for index, raster in ((1, self.invoice), (5, self.small)):
            self.canvases[index].drawImage.assert_called_once_with(raster, 0, 0, width=595, height=842)
        for index, raster in ((3, self.skewed.filter.return_value), (4, self.sideways)):
            self.canvases[index].drawImage.assert_called_once_with(
                raster, 0, 0, width=595, height=842, preserveAspectRatio=True, anchor="c",
            )


class PaddleProbe(unittest.TestCase):
    def test_paddle_probe_writes_the_synthetic_orientation_report(self):
        doc, page = document()
        open_pdf = Mock(return_value=doc)
        pipeline = Mock()
        pipeline.predict.return_value = [NS(json={"res": {
            "rec_texts": ["Synthetic invoice", "Total due"],
            "rec_scores": [0.98, 0.91],
            "doc_preprocessor_res": {"angle": 90},
        }})]
        ocr = Mock(return_value=pipeline)
        root = Path(__file__).resolve().parent.parent / "eval" / "au"
        image = root / "pdf" / "scan-sideways.pdf.png"
        with (
            patch.dict(sys.modules, {"pypdfium2": NS(PdfDocument=open_pdf), "paddleocr": NS(PaddleOCR=ocr)}),
            patch("importlib.metadata.version", side_effect={"paddleocr": "9.8.7", "paddlepaddle": "6.5.4"}.__getitem__),
            patch("time.perf_counter", side_effect=[0, 0.025, 0.1, 0.145]),
            patch.object(Path, "write_text", autospec=True) as write_report,
            redirect_stdout(StringIO()) as output,
        ):
            load("probe-paddle")

        open_pdf.assert_called_once_with(root / "pdf" / "scan-sideways.pdf")
        page.render.assert_called_once_with(scale=2)
        page.render.return_value.to_pil.return_value.save.assert_called_once_with(image)
        self.assertIs(ocr.call_args.kwargs["use_doc_orientation_classify"], True)
        pipeline.predict.assert_called_once_with(str(image))
        write_report.assert_called_once()
        destination, raw = write_report.call_args.args
        self.assertEqual(destination, root / "paddle-probe.json")
        self.assertEqual(write_report.call_args.kwargs, {"encoding": "utf-8"})
        report = json.loads(raw)
        self.assertEqual(report["engine"], "PaddleOCR 9.8.7 / PaddlePaddle 6.5.4 / PP-OCRv6 Small")
        self.assertEqual(json.loads(output.getvalue()), report)
        self.assertIs(report["syntheticOnly"], True)
        self.assertEqual((report["setupMs"], report["inferenceMs"]), (25, 45))
        self.assertEqual(report["pages"], [{
            "page": 1, "text": "Synthetic invoice\nTotal due", "extraction": "ocr",
            "warnings": [], "angle": 90, "scores": [0.98, 0.91],
        }])


class PaddleCommandLine(unittest.TestCase):
    def setUp(self):
        doc, _ = document()
        self.open_pdf = Mock(return_value=doc)
        self.pipeline = Mock()
        self.pipeline.predict.return_value = [NS(json={"res": {
            "rec_texts": ["Synthetic invoice", "Total due"], "rec_scores": [0.98, 0.91],
        }})]

        def construct_pipeline(**_options):
            print("Synthetic model setup")
            with socket.socket() as client:
                for connect in (socket.create_connection, client.connect, client.connect_ex):
                    with self.assertRaisesRegex(RuntimeError, "Network access is disabled"):
                        connect(("example.invalid", 443))
            return self.pipeline

        self.engine = Mock(side_effect=construct_pipeline)
        self.modules = {
            "numpy": NS(asarray=Mock(return_value=MagicMock())),
            "pypdfium2": NS(PdfDocument=self.open_pdf),
            "paddleocr": NS(PaddleOCR=self.engine),
        }

    def test_single_pdf_uses_local_models_and_clean_json_stdout(self):
        models = {
            "doc_orientation_classify": "PP-LCNet_x1_0_doc_ori",
            "textline_orientation": "PP-LCNet_x1_0_textline_ori",
            "text_detection": "PP-OCRv6_small_det",
            "text_recognition": "PP-OCRv6_small_rec",
        }
        options = dict(use_doc_orientation_classify=True, use_doc_unwarping=False,
                       use_textline_orientation=True, device="cpu", enable_mkldnn=False)
        script = Path(__file__).with_name("extract-paddle.py")
        unguarded = AssertionError("Unexpected network call")
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict(sys.modules, self.modules),
            patch.object(paddle.os, "environ", {}) as environment,
            patch.object(socket, "create_connection", side_effect=unguarded),
            patch.object(socket.socket, "connect", side_effect=unguarded),
            patch.object(socket.socket, "connect_ex", side_effect=unguarded),
            redirect_stdout(StringIO()) as stdout,
            redirect_stderr(StringIO()) as stderr,
        ):
            pdf = Path(folder) / "fixture.pdf"
            pdf.write_bytes(b"%PDF synthetic fixture")
            for option, name in models.items():
                model_dir = Path(folder) / name
                model_dir.mkdir()
                for required in ("inference.json", "inference.pdiparams", "inference.yml"):
                    (model_dir / required).touch()
                options[f"{option}_model_name"] = name
                options[f"{option}_model_dir"] = str(model_dir.resolve())
            with patch.object(sys, "argv", [str(script), str(pdf), "1", folder]):
                runpy.run_path(str(script), run_name="__main__")

        self.engine.assert_called_once_with(**options)
        self.open_pdf.assert_called_once_with(str(pdf))
        self.pipeline.predict.assert_called_once()
        self.assertEqual((environment["HF_HUB_OFFLINE"], environment["MODELSCOPE_OFFLINE"]), ("1", "1"))
        self.assertEqual(stderr.getvalue(), "Synthetic model setup\n")
        self.assertEqual(json.loads(stdout.getvalue()), [{
            "page": 1, "text": "Synthetic invoice\nTotal due", "extraction": "ocr",
            "warnings": [], "ocrEngine": "paddleocr-3.7.0-pp-ocrv6-small",
            "ocrLineConfidence": [0.98, 0.91],
        }])


if __name__ == "__main__":
    unittest.main()

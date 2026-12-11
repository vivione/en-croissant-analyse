# Fine-tuning kit: teach Gemma 4 31B to write the coach's comments

This folder trains an open model on the training set that `pnpm run review:dataset` builds
(see [Building a training set](../docs/game-review.md#building-a-training-set)). It then writes
the trained model's answers, and the untrained model's answers, to the same list of requests, so
that both can be judged blind.

You do not need to have done this before. Follow the steps in order. Every command goes in a
terminal on the rented machine, one block at a time.

## 1. What this does and what it costs

The scripts take Google's Gemma 4 31B (licence Apache 2.0) and train a small add-on to it, called
an **adapter** (a few hundred megabytes of extra weights; the big model itself does not change).
The adapter teaches the model to write the coach's JSON comment straight away, without its
"thinking" mode. The method is **QLoRA**: the big model is loaded in 4-bit form (a compressed
copy that fits in less memory) and only the adapter is trained.

You need one rented NVIDIA GPU with **48 GB or more** of memory for a few hours.

Prices seen in December 2026 (check the live price, they change often and the sources disagree):

| GPU        | Memory | RunPod, per hour  | Comment                           |
| ---------- | ------ | ----------------- | --------------------------------- |
| RTX A6000  | 48 GB  | about $0.33–$0.69 | cheapest that should fit; slowest |
| L40S       | 48 GB  | about $0.86–$1.09 | faster than the A6000             |
| A100 80 GB | 80 GB  | about $1.39–$2.19 | the comfortable choice            |
| H100 80 GB | 80 GB  | about $2.69–$4.39 | fastest, most expensive           |

How long a whole pilot takes (download, dry run, training, the two answer files) for a set of
about 2,000 lines, **all estimates** (step 5 shows the arithmetic; nobody has published a
training time for this model on these GPUs, and the memory figures come from search results, not
from pages we could read). The time grows with the number of lines: 3,000 lines take one and a
half times as long.

| GPU        | Training (2 epochs) | Whole pilot | Cost at the prices above |
| ---------- | ------------------- | ----------- | ------------------------ |
| H100 80 GB | about 3–5 hours     | 5–8 hours   | about $13–$35            |
| A100 80 GB | about 6–10 hours    | 8–13 hours  | about $11–$28            |
| RTX A6000  | about 12–20 hours   | 15–24 hours | about $5–$17             |

The L40S probably sits between the A100 and the A6000. On an A6000 the training needs at least a
whole night. The dry run (step 4) prints the real speed of your GPU: if its estimate is beyond
your budget, stop the pod and re-plan before the real run.

Be aware: these scripts were written from Unsloth's official Gemma 4 31B notebook. Their first
run on a GPU (one H100, December 2026, with the package versions step 4 installs) found and fixed
problems in the generation path. Libraries change every month, so another GPU or a later install
can behave differently. That is why step 4 has a **dry run**: it trains for a few steps on the longest lines, then a second
command generates a few answers, so that any problem shows up in minutes rather than after
hours. The scripts also check themselves before training and stop with an explanation when
something is off.

## 2. Choosing and renting the GPU

**Pick one GPU with 48 GB or more**: RTX A6000, L40S or A100 80 GB. A 24 GB card (RTX 4090,
RTX 3090) is not enough: about 22 GB was reported for this model with 2,048-token examples (a
search result, not a page we could read), and ours are about 3,000 tokens, up to 6,000. **80 GB (A100) is the comfortable choice**: no memory
worries and faster training.

The worked example below uses RunPod. The steps come from RunPod's documentation as seen in search
results; **the labels on the buttons may differ** from what is written here.

1. Create an account on runpod.io and add some credit (for example $25).
2. Go to **Pods** and click **Deploy** (the label may differ).
3. Choose the GPU (for example "A100 80GB" or "RTX A6000"), and **On-Demand** rather than Spot or
   Interruptible (a spot machine can be taken away in the middle of the training).
4. Choose the template **Runpod PyTorch** (the default; the label may differ). It gives you a
   machine with Python, PyTorch and JupyterLab.
5. Set the disks (the labels may differ):
   - **Volume disk**: 100 GB, mounted at `/workspace`. Everything you keep goes there: the model
     download (probably about 62 GB, an estimate), the code, the data, the checkpoints (about 1 GB
     each, an estimate) and the results. It survives a restart of the pod.
   - **Container disk**: 50 GB. This holds the installed Python packages. It is probably wiped
     when the pod stops (we could not read RunPod's page on this).
6. Click **Deploy**. Billing starts now, by the second according to search results (check the
   live page), until you stop the pod.
7. When the pod is running, click **Connect** and open **JupyterLab**. In JupyterLab, open
   **File > New > Terminal**. That is where the commands go.

**When you are done, stop or terminate the pod**, or it keeps billing:

- **Stop**: the GPU is released and the GPU billing stops. The files in `/workspace` are kept,
  and RunPod bills the storage (about $0.20 per GB per month while stopped, so about $20 a month
  for 100 GB; from search results, check the live page). Everything outside `/workspace`, such as the installed packages, is lost. When you
  start the pod again, the same kind of GPU may not be free.
- **Terminate**: everything is deleted, including `/workspace`, and all billing ends. **Download
  your results first** (step 6).

We could not read RunPod's own pages on what stop and terminate keep; check them if your files
matter.

European alternatives: Scaleway (L40S 48 GB about €1.40 per hour, H100 about €2.73, excluding
VAT, billed per minute, some GPUs need an identity check) and OVHcloud (L40S about €1.40, A100
about €2.75, probably excluding VAT and possibly older prices); from search results, check the live
pages. How you open a terminal there was not researched.

## 3. Getting the code and the data onto the machine

Go to the volume, so that everything survives a restart:

```bash
cd /workspace
```

Get the code (the branch that holds this kit):

```bash
git clone https://github.com/vivione/en-croissant-analyse.git
```

```bash
cd /workspace/en-croissant-analyse
git checkout API-Explanation
```

Check that the kit is there:

```bash
ls training
```

It should list `README.md`, `common.py`, `generate.py`, `train.py` and a few more files. **If
`training` is missing ("No such file or directory"), stop the pod (step 2): the kit has not been
pushed to the branch yet. Ask for it to be pushed, then start again.**

If the repository is private, git asks for a user name and a password: give your GitHub user
name and, as the password, a GitHub personal access token (GitHub settings, Developer settings).

Make a folder for the data:

```bash
mkdir -p /workspace/data
```

Now upload the three files `train.jsonl`, `heldout.jsonl` and `eval-requests.jsonl`. In
JupyterLab's file browser (the left panel), go to `workspace/data` (double-click the folders)
and drag the files from your computer onto the panel. `eval-requests.jsonl` is the fixed list of
evaluation requests (one line per request, with an `id` and the system and user messages). No
tool in this repository writes it: it comes from whoever sent you the data. If you were not given
one, use the held-out lines (their reference answers are ignored):

```bash
cp -n /workspace/data/heldout.jsonl /workspace/data/eval-requests.jsonl
```

If you were sent the set as one archive instead (for example `pilot-1-training-set.tar.gz`),
upload that file to `workspace/data` the same way and unpack it there:

```bash
tar -xzf /workspace/data/pilot-1-training-set.tar.gz -C /workspace/data --strip-components=1
```

Check that they arrived:

```bash
ls -l /workspace/data
```

## 4. Installing, then the dry run

**Every time you open a new terminal** (also in steps 5 and 6, after a closed browser tab, or the
next morning), first run this block. It goes to the code folder, and tells the download library to
keep the model on the volume, not on the container disk (which is too small and wiped on a stop):

```bash
cd /workspace/en-croissant-analyse && export HF_HOME=/workspace/hf
```

Install the packages. These are the lines of Unsloth's notebook (see `requirements.txt` for what
each one is for). They take a few minutes:

```bash
pip install unsloth==2026.12.6
```

```bash
pip install --no-deps transformers==5.5.0 "tokenizers>=0.22.0,<=0.23.0"
```

```bash
pip install "huggingface_hub>=1.5.0,<2.0"
```

```bash
pip install "$(python3 training/common.py torchcodec-spec)"
```

```bash
pip install --no-deps --upgrade timm
```

After a stop and restart of the pod, run the install lines again (the packages live on the
container disk). The model download is kept.

Check that the self-test passes (it needs no GPU and takes a second):

```bash
python3 -m unittest discover -s training -p 'test_*.py'
```

Now the **dry run**. The first time, it downloads the model (probably about 62 GB, maybe 10 to 30
minutes; both are estimates). Its output is also saved in `/workspace/dry-run.log`:

```bash
python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/dry-run --dry-run 2>&1 | tee /workspace/dry-run.log
```

A good dry run prints, in this order:

1. `Read 2000 training lines and 100 held-out lines; every line is valid.` (your numbers).
2. `GPU: ...` with the name and memory of your GPU.
3. Loading messages from Unsloth, possibly the warning
   `This Gemma-4 model expects an empty thought channel on non-thinking turns`. That warning is
   expected.
4. `Template: the generation prompt ends with the empty thought channel: thinking is off`.
   (If the prompt turns thinking on, or lacks that empty channel, the script stops here.)
5. `Token lengths, training: ... max ... tokens`, then one complete training example, as the
   model sees it.
6. `What is trained in ...`: only the JSON comment followed by `<turn|>` (maybe preceded by
   `<|channel>thought` and `<channel|>`, maybe followed by a second `<turn|>` or `<eos>` that the
   trainer adds; a `note:` line says so, and that is fine), then `Label check passed on all ...
   examples`, the name of the data collator, and `The labels of a real training batch ... equal
   the masked column`.
7. A few lines of training progress with a `loss` value, then `Evaluation ... works`.
8. `Peak GPU memory: ... GB`, the training speed in tokens per second and the **estimated time
   of the real run**. Write those down. (Unsloth uses the free memory of the GPU to go faster,
   so the peak is not the least the training needs.)

Then check the generation path, which the answers of step 6 depend on. This loads the untrained
model in a new process and answers 8 requests (a few minutes):

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/dry-run/answers-check.jsonl --limit 8 2>&1 | tee -a /workspace/dry-run.log
```

It should print `Batch check passed: generating in batches` before the answers and end with
`8 of 8 requests answered`. The untrained model usually wraps its JSON in a code fence, so
"bare JSON" may be 0 while "would be accepted by the app" is 8; that is expected. If it prints
`warning: the batch check did not pass` instead, the answers still come, but treat it as a failed
dry run (see "If something goes wrong" below).

If either command stops with `STOPPED: ...` or an error, read the message: it says what is wrong.
Do not go on to the real run; see "If something goes wrong" below. Send `/workspace/dry-run.log` (download it from
JupyterLab's file browser), then **Stop** the pod (not Terminate: the model download is kept)
until you have an answer.

## 5. The real run

Start with the block of step 4 in every new terminal:

```bash
cd /workspace/en-croissant-analyse && export HF_HOME=/workspace/hf
```

How long it takes: the training reads every token of every line once per epoch (one pass over the
data). With 2,000 lines of about 3,000 tokens and 2 epochs, that is 2,000 × 3,000 × 2 = 12
million tokens. If the GPU trains about 500 tokens per second (**a guess** for an A100, from the
size of the model and the speed of the GPU; the dry run prints the real figure for your GPU), that
is 24,000 seconds, about 6.7 hours. An H100 may be about twice as fast, an A6000 about half as
fast. Use the estimate the dry run printed; before training, the script also measures the
held-out loss of the untrained model, which takes a few minutes.

The real run takes hours, and a closed browser tab would stop a command typed in the normal way.
Start it with `nohup`, which keeps it running in the background and writes everything it prints
to a file (`-u` makes Python write each line at once, so the file is up to date):

```bash
mkdir -p /workspace/out/pilot-1
```

```bash
nohup python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 > /workspace/out/pilot-1/train.log 2>&1 &
```

**Or, for a run overnight**, one command that trains and then writes both answer files of step 6,
so that the GPU does not sit idle (and billing) between the steps. Each step starts only if the
one before succeeded. The pod keeps billing after the last step until you stop it:

```bash
nohup sh -c 'python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --adapter /workspace/out/pilot-1/adapter --out /workspace/out/pilot-1/answers-tuned.jsonl && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/pilot-1/answers-base.jsonl' > /workspace/out/pilot-1/all.log 2>&1 &
```

Follow it (press Ctrl+C to stop following; the training goes on). Use `all.log` in place of
`train.log` if you started the overnight command:

```bash
tail -f /workspace/out/pilot-1/train.log
```

With the overnight command, each of the two answer runs should print
`Batch check passed: generating in batches` in `all.log` a few minutes after it starts. If one
prints `warning: the batch check did not pass`, it is writing its answers one at a time, many
times slower, while the pod bills: stop it as "If something goes wrong" below says.

If you prefer `tmux` (a terminal that keeps running when you disconnect), install it and start a
session:

```bash
apt-get update && apt-get install -y tmux
```

```bash
tmux new -s train
```

Inside it, run the block of step 4, then the training, which also writes its output to
`train.log`:

```bash
cd /workspace/en-croissant-analyse && export HF_HOME=/workspace/hf
```

```bash
python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 2>&1 | tee /workspace/out/pilot-1/train.log
```

Leave it with Ctrl+B then D; come back to it with:

```bash
tmux attach -t train
```

What the loss should do: before training, the log prints `Held-out loss before training` (the
untrained model). Then every 10 steps it prints a `loss` (how wrong the model's predictions of the
comment are; lower is better; only the comment's tokens count). It should fall quickly in the
first tens of steps, then slowly. At the end of each epoch it prints an `eval_loss` on the
held-out lines. After epoch 1 that number should be clearly below the value before training, and
after epoch 2 it should stay level or go down a little. If it goes clearly **up** at epoch 2 while
the training loss keeps falling, the model is learning the training lines by heart: note it in
your report (the checkpoints in `/workspace/out/pilot-1/checkpoints` include the one at the end of
epoch 1; with the default settings it is `checkpoint-250`).

If the run is interrupted (pod stopped, crash), start it again with `--resume`. It continues from
the last checkpoint, which is written every 50 updates (`--save-steps`), so at most those updates
are done again. Use the same options as before (the script checks):

```bash
nohup python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 --resume > /workspace/out/pilot-1/train-resume.log 2>&1 &
```

If it says `there is no checkpoint`, the run stopped before its first checkpoint: run the first
command again, without `--resume`.

At the end it prints where things are:

- `/workspace/out/pilot-1/adapter`: the trained adapter. **This is the model: keep it.**
- `/workspace/out/pilot-1/run.json`: the options, package versions, GPU, token statistics, time,
  peak memory, the held-out loss before training and per epoch.
- `/workspace/out/pilot-1/log.jsonl`: every loss the trainer logged.

## 6. Producing the answers for the evaluation

If you used the overnight command of step 5, this is already done: skip to the downloads below.

Start with the block of step 4 in every new terminal:

```bash
cd /workspace/en-croissant-analyse && export HF_HOME=/workspace/hf
```

Run `generate.py` twice on the same requests: once with the adapter (the trained model), once
without it (the untrained model, the control). Both use the same prompt, thinking off, and the
sampling a server applies when the app sends no temperature. Each takes roughly 15 to 60 minutes
for a few hundred requests (an estimate; it prints its speed as it goes). It generates 4 requests
at a time (`--batch-size`) after a check on two requests: they are answered together, and each
word the batch wrote must be the one the model prefers when it reads that request alone, or as
good as (it prints the figures as a `Batch check` line). If the check does not pass, it goes one
request at a time, which is many times slower: see "If something goes wrong" below.

The trained model:

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --adapter /workspace/out/pilot-1/adapter --out /workspace/out/pilot-1/answers-tuned.jsonl
```

The untrained model:

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/pilot-1/answers-base.jsonl
```

If one is interrupted, run the same command again: answers already written are kept and skipped.
Each prints at the end two counts: the answers that are bare JSON with the four keys (what the
training teaches), and the answers the app would accept (it also takes JSON wrapped in markdown
fences or in a sentence). Each line of the files holds the raw `answer`, those two flags (`valid`,
`validForApp`), the extracted comment (`answerJson`) and `promptSha256`, which must be the same in
both files (same prompt).

**Download and send back** these four files (right-click them in JupyterLab's file browser, then
Download):

- `/workspace/out/pilot-1/run.json`
- `/workspace/out/pilot-1/log.jsonl`
- `/workspace/out/pilot-1/answers-tuned.jsonl`
- `/workspace/out/pilot-1/answers-base.jsonl`

Also keep `/workspace/out/pilot-1/train.log` (or `all.log`). The `/workspace/out/pilot-1/adapter`
folder is the model: keep it. To download a folder, pack it first, then download the `.tar` file:

```bash
tar -cf /workspace/adapter-pilot-1.tar -C /workspace/out/pilot-1 adapter
```

Then stop or terminate the pod (step 2).

## 7. What happens next, and if something goes wrong

Next: the two answer files are shuffled and judged blind (the judge does not know which model wrote
which answer). The judge reads the `answerJson` field, not the raw text, so that markdown fences or
a sentence around the JSON do not give away which model wrote it. Serving the model in the app comes after the pilot: vLLM, a common server, has an
open bug where Gemma 4 adapters load but have no effect, so the kit does not serve through it yet.
Until then, the answer files can also go through the model comparison of the repository, next to
other models: see [Comparing a model that is not served yet](../docs/game-review.md#comparing-a-model-that-is-not-served-yet).

If something goes wrong:

- **Out of memory** (`STOPPED: the GPU ran out of memory`, or `CUDA out of memory`): the memory
  depends on the longest lines actually trained, so lowering `--max-seq-length` does not help.
  Either rent a bigger GPU (80 GB), or leave the longest lines out with `--drop-longer-than N`
  (for example N = the 95th percentile of the token-length report; the script says how many lines
  it left out). Run the dry run again with the same option first.
- **The download stalls** or fails: press Ctrl+C and run the same command again; it continues
  where it stopped. Check that the volume has free space (`df -h /workspace`) and that
  `HF_HOME` is set. If it fails with a 401 or "gated" message, the model needs a Hugging Face
  account: create a token at huggingface.co (Settings, Access Tokens) and run
  `export HF_TOKEN=...` with it before the command.
- **A template or label check fails** (`STOPPED: the chat template check failed`,
  `the answer-only mask is wrong`, or `the labels the model receives ... differ`): **stop, do not
  train**, and send back the whole output (`/workspace/dry-run.log`). Then **Stop** the pod (not
  Terminate) until you have an answer. It means the installed version renders or masks the text
  differently from what the kit was written for, and a training run would teach the model the
  wrong thing.
- **The batch check does not pass** (`warning: the batch check did not pass`, or
  `the batch check itself failed`): the answers are still right, but they are written one request
  at a time, many times slower (on our run 3 words a second against 40 with `--batch-size 16`).
  Stop the run: Ctrl+C if it runs in your terminal, or this if it runs in the background:

  ```bash
  pkill -INT -f training/generate.py
  ```

  The answers written so far are kept, and the same command later continues after them. Send the
  `Batch check` lines of the log. `--no-batch-check` starts the batches without the check; use it
  only once someone has read those lines and found the batches sound.

- **A line of the data is wrong** (`STOPPED: train.jsonl line 17: ...`): the file is not the one
  the dataset tool wrote, or it was cut during the upload. Upload it again.
- **No CUDA GPU was found**: you are not on the GPU machine, or the pod has no GPU. If
  `nvidia-smi` does show the GPU, the torch that the install brought may not match the machine's
  driver (not verified; it depends on the template). Send the output of these two commands, and
  next time pick the newest PyTorch template:

  ```bash
  nvidia-smi
  ```

  ```bash
  python3 -c "import torch; print(torch.__version__, torch.version.cuda)"
  ```

## 8. Why these settings

You can change each with an option of `train.py` (`python3 training/train.py --help` lists them).

- **Rank 16, alpha 16** (`--rank`, `--alpha`): the rank is the size of the adapter. The notebook
  uses 8; 16 gives the adapter more room for a task with long, structured answers, while staying
  small. The notebook recommends alpha at least equal to the rank; a higher rank can learn more
  but also learn the training lines by heart more easily.
- **Learning rate 1e-4** (`--lr`): how big each correction is. The notebook uses 2e-4 for a short
  60-step demo, with the comment "Reduce to 2e-5 for long training runs". 1e-4 is five times that
  2e-5: our run is 500 updates, not thousands, and with alpha equal to the rank the adapter's
  updates are not scaled up, so a value between the two seemed right. This is a judgement, not a
  measured result. If the held-out loss jumps around or rises early, try 5e-5.
- **A checkpoint every 50 updates** (`--save-steps`): an interruption loses at most 50 updates
  (roughly 20 to 40 minutes, an estimate). Each checkpoint takes about 1 GB of the volume (an
  estimate).
- **2 epochs** (`--epochs`): each line is seen twice. One pass often leaves the format unsettled;
  three or more on 2,000 lines risk learning them by heart. The held-out loss per epoch tells you
  which was right.
- **Effective batch 8** (`--batch-size 1`, `--grad-accum 8`): the model sees one example at a time
  (the examples are long and memory is limited) and makes one correction every 8 examples, which
  smooths the training.
- **Loss on the answer only**: the model is corrected only on the comment it writes, not on the
  dossier it reads. Learning to repeat the dossier would waste the training and could teach it to
  copy text into its answers. The script checks the mask on every example before training.
- **Thinking off**: the app wants the comment directly, quickly and cheaply. Gemma 4 can "think"
  in a hidden channel first; the template used here closes that channel empty before the answer,
  both in training and in generation, so the model learns to answer at once.
- **4-bit** (QLoRA): the 31B model takes about 62 GB in 16-bit. In 4-bit it should fit in a
  48 GB GPU with room for long examples (an estimate; the dry run prints the real peak). The adapter is trained in full precision on top, which
  keeps most of the quality.
- **The 31B, not the 26B A4B**: the 26B A4B is a "mixture of experts" model, and several problems
  with LoRA on it have been reported. `--base` can change the model, but the kit is written and
  checked for the 31B.

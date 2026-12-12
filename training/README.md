# Fine-tuning kit: teach Gemma 4 31B to write the coach's comments

This folder trains an open model on the training set that `pnpm run review:dataset` builds
(see [Building a training set](../docs/game-review.md#building-a-training-set)). It then writes
the trained model's answers, and the untrained model's answers, to the same list of requests, so
that both can be judged blind.

You do not need to have done this before. Follow the steps in order. Every command goes in a
terminal on the rented machine, one block at a time.

## 1. What this does and what it costs

The scripts take Google's Gemma 4 31B (licence Apache 2.0) and train a small add-on to it, called
an **adapter** (522 MB of extra weights on the first measured run; the big model itself
does not change). The adapter teaches the model to write the coach's JSON comment straight away,
without its "thinking" mode. The method is **QLoRA**: the big model is loaded in 4-bit form (a
compressed copy that fits in less memory) and only the adapter is trained.

You need one rented NVIDIA GPU with **80 GB or more** of memory (for example an A100 80 GB, an H100
or an RTX PRO 6000) for a few hours to a night, depending on the size of your set (about 4 hours for
the pilot set, about 14 for set 2, four times as large, below). A 48 GB card is not enough for the
pilot set: its training lines are 2,100 to 3,400 tokens long (a **token** is a piece of a word, the
unit the model reads), and with them the training used up to 62 GB of GPU memory (64.7 GB counting
what PyTorch kept in reserve, the figure the script prints; measured on one H100 NVL at Runpod,
11 December 2026). Longer lines need more memory: a second set, "set 2", with lines of up to
4,424 tokens (the pilot's longest has 3,371), used 65.5 GB (69.0 GB reserved; measured on one
RTX PRO 6000 at Runpod, 11 and 12 December 2026).

Prices in Runpod's price list on 11 December 2026 (the RTX PRO 6000: 12 December 2026), per hour,
in its two offers: **Community Cloud** (machines of independent providers, cheaper) and **Secure
Cloud** (machines in professional data centres; both measured runs used Secure Cloud). Check the
live price, it changes often:

| GPU             | Memory | Community Cloud | Secure Cloud | Comment                                                      |
| --------------- | ------ | --------------- | ------------ | ------------------------------------------------------------ |
| RTX A6000       | 48 GB  | $0.33           | $0.69        | does not fit the pilot set (62 GB measured peak)             |
| L40S            | 48 GB  | $0.79           | $1.09        | does not fit the pilot set (62 GB measured peak)             |
| A100 PCIe 80 GB | 80 GB  | $1.19           | $2.09        | cheapest that should fit; slower than an H100 (not measured) |
| A100 SXM 80 GB  | 80 GB  | $1.39           | $2.19        | should fit; not measured                                     |
| RTX PRO 6000    | 96 GB  | $1.69           | $2.69        | the GPU of the second measured run                           |
| H100 PCIe 80 GB | 80 GB  | $1.99           | $2.89        | should fit; not measured (none was free that day)            |
| H100 NVL        | 94 GB  | $2.59           | $3.19        | the GPU of the first measured run                            |
| H100 SXM 80 GB  | 80 GB  | $2.69           | $4.39        | should fit; not measured                                     |

Nobody ran the kit on a 48 GB card: what rules them out is the peak measured on the H100 NVL,
which is higher than their whole memory. The 80 GB cards should fit, since both measured peaks
are below 80 GB, but no 80 GB card was measured, and with the longer lines of set 2 the margin is
small (69 GB reserved of 80).

How long the training takes. Two runs were measured, each on its own data set and its own GPU,
both in Secure Cloud: the pilot set (2,916 training lines) on an H100 NVL, and set 2 (11,744
longer lines, of 2,800 to 4,400 tokens) on an RTX PRO 6000. The A100 row is an **estimate**. The
time grows with the number of tokens: twice as many lines of the same length take about twice
as long.

| GPU, set              | Training (2 epochs)      | Speed                              | Cost of the training                  | Whole session                                |
| --------------------- | ------------------------ | ---------------------------------- | ------------------------------------- | -------------------------------------------- |
| H100 NVL, pilot set   | 2.44 hours (measured)    | 1,783 tokens per second (measured) | about $7.80                           | a little under 4 hours, about $12 (estimate) |
| RTX PRO 6000, set 2   | 12.0 hours (measured)    | 1,934 tokens per second (measured) | about $32 (12.0 hours at $2.69)       | 13.7 hours, about $37 (measured)             |
| A100 80 GB, pilot set | about 5 hours (estimate) | about half the H100's (estimate)   | about $6–$11 (5 hours at $1.19–$2.19) | not estimated                                |

On the H100, the training time, the speed and the cost of the training are measured. The whole pilot
(install, download, dry run, training, the two answer files) is an estimate built from the measured
steps: our own first run took about 4.7 hours of pod time and about $15, because it included detours
(three dry runs, a stalled generation that had to be fixed). On the RTX PRO 6000 the whole session
is measured: 13.7 hours of pod time at $2.69 (about $37) for the install, the dry run, the training
and three answer files of 340 requests each. The two speeds were measured on different lines, so
they do not compare the two GPUs exactly. For the A100 80 GB, "about half as fast as an H100" is a
common rule for this kind of work, not a measurement. The dry run (step 4) prints the speed of your
GPU and an estimate of the training time. That estimate is too high, because the dry run's speed
includes the start-up: on the RTX PRO 6000 the real run took about 60% of it (12.0 hours against
20.9). If even 60% of the estimate is beyond your budget, stop the pod and re-plan before the real
run.

Be aware: these scripts were written from Unsloth's official Gemma 4 31B notebook. They have run
end to end twice. First the pilot set: the training, the answers of the trained model and the
answers of the untrained model, on one H100 NVL at Runpod on 11 December 2026, with the package
versions step 4 installed that day (torch 2.14.1, unsloth 2026.12.6, unsloth_zoo 2026.12.5,
transformers 5.5.0, trl 1.19.0, peft 0.22.0, bitsandbytes 0.50.2). That run found and fixed
problems in the generation path. Then set 2: the training and the answers of the trained model,
on one RTX PRO 6000 at Runpod on 11 and 12 December 2026, with the same versions except
unsloth_zoo 2026.12.6 and bitsandbytes 0.51.0. The kit has not run on any other GPU, with any
other versions, or on a 48 GB card. Libraries change every month, so another GPU or a later
install can behave differently. That is why step 4 has a **dry run**: it trains for a few steps
on the longest lines, then a second command generates a few answers, so that any problem shows up
in minutes rather than after hours. The scripts also check themselves before training and stop
with an explanation when something is off.

## 2. Choosing and renting the GPU

**Pick one GPU with 80 GB or more.** The kit has run on two: an H100 NVL (94 GB) and an RTX PRO
6000 (96 GB). The RTX PRO 6000 is the safest choice: it is measured, it has room even for long
lines, and it costs less per hour than the H100 NVL. An A100 80 GB is the cheapest that should
fit, but it is probably slower, nobody has measured it, and with lines as long as set 2's its
80 GB leave little margin. A 48 GB card (RTX A6000, L40S) is not enough: the pilot set alone needed 62 GB (measured
on one H100 NVL at Runpod, 11 December 2026). A 24 GB card (RTX 4090, RTX 3090) is even further
from it. If your own set has much shorter lines, a smaller card might do, but nobody has measured
how short they would have to be.

The worked example below uses Runpod. The steps follow Runpod's documentation as it read in
December 2026 and the measured runs; **the labels on the buttons may differ** from what is
written here, where the documentation did not give them.

1. Create an account on runpod.io and add credit: about $25 is enough for the pilot set, but set
   2, four times as large, cost about $37 (step 1), so load more if your set is larger. As
   Runpod's documentation said in December 2026, you need at least one hour's worth of credit
   for the chosen machine to start an on-demand pod.
2. Go to **Pods** and click **Deploy**.
3. Choose the GPU (for example "A100 80GB", "H100 NVL" or "RTX PRO 6000"), and **On-Demand** rather
   than Spot or Interruptible (a spot machine can be taken away in the middle of the training).
4. Choose the template **Runpod PyTorch** (both measured runs used "Runpod Pytorch 2.8.0"; the
   label may differ). It gives you a machine with Python, PyTorch and JupyterLab.
5. Set the disks (the labels may differ):
   - **Volume disk**: 60 GB is enough for a pilot, 100 GB is comfortable. It is mounted at
     `/workspace`, and everything you keep goes there: the model download (18 GB), the code, the
     data, the checkpoints (10 of them took 7.3 GB on the first measured run, about 0.75 GB each)
     and the results (the adapter is 522 MB). At the end the volume held about 26 GB on the first
     measured run. Every checkpoint is kept, so a larger set needs more room: with the default of
     one every 50 updates, a set the size of set 2 would write 58 checkpoints, about 43 GB. For such
     a set, take 100 GB, or write fewer checkpoints with `--save-steps` (the second run used
     `--save-steps 367` and ended at 28 GB). The volume survives a stop of the pod.
   - **Container disk**: 50 GB. This holds the installed Python packages. As Runpod's
     documentation said in December 2026, it is temporary and erased when the pod stops.
6. Click **Deploy On-Demand** (the label the documentation gave in December 2026). Billing starts
   now: the GPU until you stop the pod, the volume disk until you terminate it (see below). As
   Runpod's documentation said in December 2026, pods are billed by the second, for the GPU and for
   the disks, with no fees for data going in or out.
7. When the pod is running, click **Connect** and open **JupyterLab** (under **HTTP Services**,
   usually port 8888). In JupyterLab, open **File > New > Terminal**. That is where the commands
   go.

**When you are done, stop or terminate the pod**, or it keeps billing. As Runpod's documentation
said in December 2026 (the buttons are in your pod's panel on the **Pods** page):

- **Stop** (square icon): the GPU is released and the GPU billing stops. The files in
  `/workspace` (the volume disk) are kept, and Runpod bills them at $0.20 per GB per month while
  the pod is stopped (against $0.10 while it runs), so about $12 a month for a 60 GB volume and
  about $20 a month for 100 GB. The container disk is erased, so everything outside
  `/workspace`, such as the installed packages, is lost. The pod keeps its volume but not its
  GPU: when you start it again, it might land on a different machine or get no GPU at all, if the
  GPUs of its machine are taken. This happened after the first measured run: starting its
  stopped pod failed ("There are not enough free GPUs on the host machine to start this pod"),
  and the second run needed a new pod on another GPU type. So download what you need before you
  stop, and do not count on restarting the same pod.
- **Terminate** (trash icon; you stop the pod first): everything is deleted for good, including
  `/workspace`, and all billing ends. **Download your results first** (step 6).

Two things can lose your files: **terminating** the pod, and your **balance reaching $0**. As
Runpod's documentation said in December 2026, when the balance reaches $0 the pods are stopped
automatically, and a pod without a network volume (a separate, paid storage that this guide does
not use) is then terminated, and its data cannot be recovered. Keep enough credit while your
files are on the pod, and download what matters.

European alternatives (their 48 GB L40S does not fit the pilot set, see above): Scaleway (L40S 48 GB
about €1.40 per hour, H100 about €2.73, excluding VAT, billed per minute, some GPUs need an identity
check) and OVHcloud (L40S about €1.40, A100 about €2.75, probably excluding VAT and possibly older
prices; check that the A100 has 80 GB, because a 40 GB A100 is too small); from search results,
check the live pages. How you open a terminal there was not researched.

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
keep the model on the volume, not on the container disk (which is wiped on a stop):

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

Now the **dry run**. The first time, it downloads the model: Unsloth's 4-bit copy, 18 GB on disk
in `/workspace/hf` (measured; it took a few minutes on Runpod, not timed exactly, and no Hugging
Face account was needed). Its output is also saved in `/workspace/dry-run.log`:

```bash
python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/dry-run --dry-run 2>&1 | tee /workspace/dry-run.log
```

A good dry run prints, in this order:

1. `Read 2916 training lines and 163 held-out lines; every line is valid.` (the pilot set's
   numbers; yours may differ).
2. `GPU: ...` with the name and memory of your GPU.
3. Loading messages from Unsloth, possibly the warning
   `This Gemma-4 model expects an empty thought channel on non-thinking turns`. That warning is
   expected. So is a warning that xformers (an optional speed-up library) cannot be loaded: on both
   measured runs it did not load with the installed torch, and Unsloth works without it.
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
8. `Peak GPU memory: ... GB`, then `Training speed in the dry run: ...` and
   `Estimated time for the real run: ... = at most about ... hours`. Write those down. The time
   is too high, because the dry run's speed includes the start-up: on the RTX PRO 6000 the dry
   run trained 1,109 tokens per second and the real run 1,934, 1.7 times as fast (12.0 hours
   instead of the 20.9 the dry run's speed gives). The peak can be a little too low: there, with
   set 2, the dry run printed 66.3 GB and the real run 69.0 GB; the real run of the pilot set on
   the H100 NVL printed 64.7 GB. (Unsloth uses the free memory of the GPU to go faster, so the
   peak is not the least the training needs.)

Then check the generation path, which the answers of step 6 depend on. This loads the untrained
model in a new process and answers 8 requests (a few minutes):

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/dry-run/answers-check.jsonl --limit 8 2>&1 | tee -a /workspace/dry-run.log
```

It should print `Batch check passed: generating in batches` before the answers and end with
`8 of 8 requests answered`. The untrained model wraps its JSON in a code fence (on the first
measured run it did so in every answer), so "bare JSON" may be 0 while "would be accepted by the
app" is 8; that is expected. If it prints `warning: the batch check did not pass` instead, the
answers still come, but treat it as a failed dry run (see "If something goes wrong" below).

If either command stops with `STOPPED: ...` or an error, read the message: it says what is wrong. Do
not go on to the real run; see "If something goes wrong" below. Send `/workspace/dry-run.log`
(download it from JupyterLab's file browser), then **Stop** the pod (not Terminate: the model
download is kept) until you have an answer.

## 5. The real run

Start with the block of step 4 in every new terminal:

```bash
cd /workspace/en-croissant-analyse && export HF_HOME=/workspace/hf
```

How long it takes: the training reads every token of every line once per epoch (one pass over the
data). The pilot set has 2,916 lines of about 2,700 tokens each, 7.84 million tokens per epoch; with
2 epochs that is about 15.7 million tokens. The H100 NVL of the first measured run trained
1,783 tokens per second, so 15.7 million / 1,783 = about 8,800 seconds, about 2.4 hours (measured:
8,798 seconds, 2.44 hours, including the two held-out evaluations of about 2 minutes each). An A100
80 GB is probably about half as fast (an estimate, not measured), about 5 hours. The same sum for
the larger set 2: 11,744 lines of about 3,560 tokens, 41.8 million tokens per epoch, 83.6 million
for 2 epochs; the RTX PRO 6000 trained 1,934 tokens per second, so 83.6 million / 1,934 = about
43,200 seconds, 12.0 hours (measured: 43,208 seconds, including two evaluations of 154 seconds
each). The dry run prints the speed of your own GPU and the estimate it gives for your set: use that
as an upper bound (step 4). Before training, the script also measures the held-out loss of the
untrained model, which took about 2 minutes more on the H100 (163 lines).

The real run takes hours, and a closed browser tab would stop a command typed in the normal way.
Start it with `nohup`, which keeps it running in the background and writes everything it prints
to a file (`-u` makes Python write each line at once, so the file is up to date):

```bash
mkdir -p /workspace/out/pilot-1
```

```bash
nohup python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 > /workspace/out/pilot-1/train.log 2>&1 &
```

**Or, for a run overnight**, one command that trains and then writes both answer files of step 6, so
that the GPU does not sit idle (and billing) between the steps. Each step starts only if the one
before succeeded. The pod keeps billing after the last step until you stop it. Before you go to bed,
check that your credit covers the whole night: the hours until you will stop the pod, times the
hourly price (on the H100 NVL at $3.19 an hour, 10 hours cost about $32; the second measured run,
set 2 with three answer files, took 13.7 hours of pod time, about $37 at $2.69). If the balance
reaches $0, Runpod stops the pod and then deletes it with all your files (see step 2):

```bash
nohup sh -c 'python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --adapter /workspace/out/pilot-1/adapter --out /workspace/out/pilot-1/answers-tuned.jsonl --batch-size 16 && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/pilot-1/answers-base.jsonl --batch-size 16' > /workspace/out/pilot-1/all.log 2>&1 &
```

**Optional: let the pod stop itself.** The same command with one addition at the end: when the
work is over, finished or failed, it tells Runpod to stop the pod, so that an idle GPU does not
bill until morning (`runpodctl` is Runpod's command-line tool, already on the machine, and
`$RUNPOD_POD_ID` is the pod's own identifier, which the machine knows):

```bash
nohup sh -c '(python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --adapter /workspace/out/pilot-1/adapter --out /workspace/out/pilot-1/answers-tuned.jsonl --batch-size 16 && python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/pilot-1/answers-base.jsonl --batch-size 16); runpodctl stop pod "$RUNPOD_POD_ID"' > /workspace/out/pilot-1/all.log 2>&1 &
```

On the first measured run this stopped the pod within half a minute (template "Runpod Pytorch
2.8.0", `runpodctl` 1.14.15; Runpod's newer documentation writes the command `runpodctl pod stop`,
which that version did not know, so check `runpodctl --help` if yours differs). A stopped pod keeps
`/workspace` and bills only the storage. To download the results you start the pod again, and that
can fail when its GPU is taken (step 2; it happened after the first measured run). The second
measured run therefore did not stop itself at the end: it had an automatic stop set a few hours
after the expected end as a safety net, and was stopped by hand once the files were downloaded.

Follow it (press Ctrl+C to stop following; the training goes on). Use `all.log` in place of
`train.log` if you started the overnight command:

```bash
tail -f /workspace/out/pilot-1/train.log
```

With the overnight command, each of the two answer runs should print
`Batch check passed: generating in batches` in `all.log` a few minutes after it starts. If one
prints `warning: the batch check did not pass`, it is writing its answers one at a time, many
times slower, while the pod bills: stop it as "If something goes wrong" below says. The same
holds if one prints `warning: batch generation failed` (a batch of 16 did not fit): see step 6.

If you prefer `tmux` (a terminal that keeps running when you disconnect), install it and start a
session:

```bash
apt-get update && apt-get install -y tmux
```

```bash
tmux new -s train
```

Inside it, run the block of step 4, then `mkdir -p /workspace/out/pilot-1` (above) if you have
not run it yet, then the training, which also writes its output to `train.log`:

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
epoch 1). An epoch has about as many updates as the number of lines divided by 8 (365 for the
pilot set's 2,916 lines), and a checkpoint is written every 50 updates. So with the commands
above the nearest checkpoint comes a little before the end of epoch 1: `checkpoint-350` for the
pilot set. The first measured run added `--save-steps 73` to its command, so its `checkpoint-365`
fell exactly at the end of epoch 1; add the same option if you want that. A checkpoint folder can
also be given to `generate.py` (step 6) as `--adapter`, to get the answers of the model at that
point, for example `--adapter /workspace/out/pilot-1/checkpoints/checkpoint-350`. The second
measured run did this for the end of epoch 1 (it had used `--save-steps 367`, so its checkpoint
there was `checkpoint-1468`).

An example of a healthy run, the first measured run on the H100 NVL (11 December 2026, the pilot
set, default options): held-out loss 1.31 before training, 0.43 after epoch 1, 0.41 after epoch 2;
training loss 1.22 at the start, 0.42 at the end of epoch 1, 0.39 at the end; peak GPU memory
64.7 GB; 1,783 tokens per second. A second example, set 2 on the RTX PRO 6000: held-out loss
1.2385 before training, 0.3657 after epoch 1, 0.3489 after epoch 2. Your figures will differ with
other data, but they should follow the same pattern.

If the run is interrupted (pod stopped, crash), start it again with `--resume`. It continues from
the last checkpoint, which is written every 50 updates (`--save-steps`), so at most those updates
are done again (about 10 minutes on the H100, where an update took about 12 seconds; about 12
minutes on the RTX PRO 6000 with the longer lines of set 2, about 14.7 seconds per update). After a
stop of the pod, run the install lines of step 4 again first. Use the same options as before
(the script checks):

```bash
nohup python3 -u training/train.py --train /workspace/data/train.jsonl --heldout /workspace/data/heldout.jsonl --out /workspace/out/pilot-1 --resume > /workspace/out/pilot-1/train-resume.log 2>&1 &
```

Follow it with `tail -f /workspace/out/pilot-1/train-resume.log` (not `train.log`).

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
sampling a server applies when the app sends no temperature. Each run first loads the model and
checks the batches, which took about 2 minutes on the H100 once the model was downloaded; it
prints its speed as it goes.

It answers several requests at a time (`--batch-size`, 4 by default) after a check on two
requests: they are answered together, and each word the batch wrote must be the one the model
prefers when it reads that request alone, or as good as (it prints the figures as a `Batch check`
line). Batches matter a lot for the time. Measured on the H100 NVL (11 December 2026): one request
at a time is very slow, 3.3 tokens per second (about 50 seconds for one answer); `--batch-size 4`
gives about 13 tokens per second; `--batch-size 16` gives 37 to 41 tokens per second. With
`--batch-size 16`, the trained model answered 340 requests in 25.5 minutes and the untrained
model in 28.4 minutes (its answers are longer). On the RTX PRO 6000 (11 and 12 December 2026,
prompts of up to 4,017 tokens), `--batch-size 16` gave 38 to 42 tokens per second, and each file
of 340 requests took 22.5 to 23 minutes. On an 80 GB GPU, use `--batch-size 16`, as in the
commands below: on the H100, with the pilot's prompts of 2,100 to 3,000 tokens, it needed 47.6 GB
of GPU memory at the peak (PyTorch may show up to 92 GB in use, but that is its own cache, not
need), well below 80 GB, so it should fit; no 80 GB card was measured. If the check does not
pass, it goes one request at a time: see "If something goes wrong" below.

If a batch does not fit in the GPU's memory, the script prints `warning: batch generation failed`
and continues one request at a time, which is many times slower. Stop it (Ctrl+C, or the
`pkill` command of "If something goes wrong" below) and run the same command again with a smaller
`--batch-size`, for example 8. The answers already written are kept.

The trained model:

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --adapter /workspace/out/pilot-1/adapter --out /workspace/out/pilot-1/answers-tuned.jsonl --batch-size 16
```

The untrained model:

```bash
python3 -u training/generate.py --requests /workspace/data/eval-requests.jsonl --out /workspace/out/pilot-1/answers-base.jsonl --batch-size 16
```

If one is interrupted, run the same command again: answers already written are kept and skipped.
Each prints at the end two counts: the answers that are bare JSON with the four keys (what the
training teaches), and the answers the app would accept (it also takes JSON wrapped in markdown
fences or in a sentence). Each line of the files holds the raw `answer`, those two flags (`valid`,
`validForApp`), the extracted comment (`answerJson`) and `promptSha256`, which must be the same in
both files (same prompt). On the first measured run, all 340 answers of the trained model were
bare JSON with the four keys (141 tokens long on average). The untrained model wrapped every one
of its 340 answers in a markdown fence (195 tokens on average): none was bare JSON, and the app
would accept all of them. On the second measured run, each of its three answer files (the final
adapter and two checkpoints, given as `--adapter`) had 340 of 340 answers as bare JSON with the
four keys.

**Download and send back** these four files (right-click them in JupyterLab's file browser, then
Download):

- `/workspace/out/pilot-1/run.json`
- `/workspace/out/pilot-1/log.jsonl`
- `/workspace/out/pilot-1/answers-tuned.jsonl`
- `/workspace/out/pilot-1/answers-base.jsonl`

Also download `/workspace/out/pilot-1/train.log` (or `all.log`) the same way. The
`/workspace/out/pilot-1/adapter` folder is the model: keep it. To download a folder, pack it first,
then download the `.tar` file:

```bash
tar -cf /workspace/adapter-pilot-1.tar -C /workspace/out/pilot-1 adapter
```

Then stop or terminate the pod (step 2).

## 7. What happens next, and if something goes wrong

Next: the two answer files are shuffled and judged blind (the judge does not know which model wrote
which answer). The judge reads the `answerJson` field, not the raw text, so that markdown fences or
a sentence around the JSON do not give away which model wrote it. Serving the model in the app comes
after the pilot: vLLM, a common server, has an open bug where Gemma 4 adapters load but have no
effect, so the kit does not serve through it yet. Until then, the answer files can also go through
the model comparison of the repository, next to other models: see [Comparing a model that is not
served yet](../docs/game-review.md#comparing-a-model-that-is-not-served-yet).

If something goes wrong:

- **Out of memory** (`STOPPED: the GPU ran out of memory`, or `CUDA out of memory`): the memory
  depends on the longest lines actually trained, so lowering `--max-seq-length` does not help.
  Either rent a GPU with more memory (80 GB at least; the H100 NVL has 94 GB, the RTX PRO 6000
  96 GB), or leave the longest lines out with `--drop-longer-than N` (for example N = the 95th
  percentile of the token-length report; the script says how many lines it left out). Run the dry
  run again with the same option first. On a 48 GB card this is not a way out for the pilot set: its
  median line is already 2,724 tokens and the training needed 62 GB with lines up to 3,371 tokens,
  so most lines would probably have to go (an estimate; nobody measured how short the lines must be
  for 48 GB).
- **The download stalls** or fails: press Ctrl+C and run the same command again; it continues
  where it stopped. Check that the volume has free space (`df -h /workspace`) and that
  `HF_HOME` is set. Neither measured run needed a Hugging Face account. On the second one the
  log carried a warning from Hugging Face all the same: `Your IP address has downloaded a large
  amount without being logged in`, and such downloads can be slowed down or blocked (rented
  machines share their addresses with other customers). The download went through that time. If
  yours is refused or crawls, or fails with a 401 or "gated" message, use a free Hugging Face
  account: create a token at huggingface.co (Settings, Access Tokens) and run
  `export HF_TOKEN=...` with it before the command.
- **A template or label check fails** (`STOPPED: the chat template check failed`,
  `the answer-only mask is wrong`, or `the labels the model receives ... differ`): **stop, do not
  train**, and send back the whole output (`/workspace/dry-run.log`). Then **Stop** the pod (not
  Terminate) until you have an answer. It means the installed version renders or masks the text
  differently from what the kit was written for, and a training run would teach the model the
  wrong thing.
- **The batch check does not pass** (`warning: the batch check did not pass`, or
  `the batch check itself failed`): the answers are still right, but they are written one request at
  a time, many times slower (on the H100 NVL, 3.3 tokens a second against 37 to 41 with
  `--batch-size 16`). Stop the run: Ctrl+C if it runs in your terminal, or this if it runs in the
  background:

  ```bash
  pkill -INT -f training/generate.py
  ```

  The answers written so far are kept, and the same command later continues after them. Send the
  `Batch check` lines of the log. `--no-batch-check` starts the batches without the check; use it
  only once someone has read those lines and found the batches sound.

- **A line of the data is wrong** (`STOPPED: train.jsonl line 17: ...`): the file is not the one
  the dataset tool wrote, or it was cut during the upload. Upload it again.
- **No CUDA GPU was found**: you are not on the GPU machine, or the pod has no GPU. If `nvidia-smi`
  does show the GPU, the torch that the install brought may not match the machine's driver. On both
  measured runs, the install replaced the template's torch 2.8.0 with torch 2.14.1 (built for CUDA
  13.0), and that worked on the template "Runpod Pytorch 2.8.0" with an H100 NVL and with an
  RTX PRO 6000; other templates and machines were not tried. Send the output of these two commands,
  and next time pick the newest PyTorch template:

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
  2e-5: the pilot run is 730 updates, and with alpha equal to the rank the adapter's updates are not
  scaled up, so a value between the two seemed right. This is a judgement, not a measured result,
  although the held-out loss fell smoothly with it on the pilot run (730 updates: 1.31, 0.43, 0.41)
  and also on the four times longer set 2 run (2,936 updates: 1.2385, 0.3657, 0.3489). If the
  held-out loss jumps around or rises early, try 5e-5.
- **A checkpoint every 50 updates** (`--save-steps`): an interruption loses at most 50 updates
  (about 10 minutes on the H100 NVL, measured at about 12 seconds per update; about 20 minutes
  on an A100 80 GB, an estimate). Each checkpoint takes about 0.75 GB of the volume (measured:
  mostly the adapter, about 490 MB, and the optimizer state, about 250 MB).
- **2 epochs** (`--epochs`): each line is seen twice. One pass often leaves the format unsettled;
  three or more on a set of 2,000 to 3,000 lines risk learning them by heart. The held-out loss per
  epoch tells you which was right.
- **Effective batch 8** (`--batch-size 1`, `--grad-accum 8`): the model sees one example at a time
  (the examples are long and memory is limited) and makes one correction every 8 examples, which
  smooths the training.
- **Loss on the answer only**: the model is corrected only on the comment it writes, not on the
  dossier it reads. Learning to repeat the dossier would waste the training and could teach it to
  copy text into its answers. The script checks the mask on every example before training.
- **Thinking off**: the app wants the comment directly, quickly and cheaply. Gemma 4 can "think"
  in a hidden channel first; the template used here closes that channel empty before the answer,
  both in training and in generation, so the model learns to answer at once.
- **4-bit** (QLoRA): the 31B model takes about 62 GB in 16-bit. In 4-bit it is much smaller (the
  download is 18 GB), but the training also needs memory for each example it reads, and that grows
  with the length of the lines: with the pilot set's lines of up to 3,371 tokens, the training
  peaked at 62.1 GB (64.7 GB reserved, the figure the script prints; measured on the H100 NVL), and
  with set 2's lines of up to 4,424 tokens at 65.5 GB (69.0 GB reserved; measured on the
  RTX PRO 6000). So it needs an 80 GB GPU, not a 48 GB one. The adapter is trained in full precision
  on top, which keeps most of the quality.
- **The 31B, not the 26B A4B**: the 26B A4B is a "mixture of experts" model, and several problems
  with LoRA on it have been reported. `--base` can change the model, but the kit is written and
  checked for the 31B.
